// lib/streaming.ts
// SSE-based streaming helper for OpenAI-compatible chat completions
// Supports native function calling via `tools` parameter.
//
// Enhanced with patterns from claude-code-haha:
//   - Multi-provider support (OpenAI-compatible + Ollama native)
//   - Max output tokens escalation (8k → 16k → 32k → 64k)
//   - Proper tool_call delta accumulation
//   - Context-length-exceeded error detection
// ─────────────────────────────────────────────────────────────────

import { normalizeToolDefinitions, type ToolDefinition } from "./toolSchemas";
import { beginProviderContextAudit, type ProviderContextAudit, type ProviderContextAuditProtocol, type ProviderDispatchTiming } from "./providerContextAudit";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  buildOpenAiResponsesRequestCandidates,
  buildAnthropicRequestBody,
  buildCloudHeaders,
  buildCloudMessagesApiUrl,
  buildGeminiRequestForAuthMode,
  createAnthropicStreamProcessor,
  ensureOpenAiChatGptCodexRequestBody,
  extractGeminiResponseText,
  extractOpenAiResponseText,
  finalizeStreamedToolCalls,
  normalizeCloudProtocol,
  normalizeCloudToolProtocol,
  resolveEffectiveCloudApiFormat,
  parseOpenAiResponsesSsePayload,
  resolveOpenAiResponsesTerminalState,
  type CloudApiProtocol,
  type CloudAuthMode,
  type CloudToolProtocol,
  type LocalReasoningEffort,
  type LocalReasoningMode,
  type OpenAiApiFormat,
  type OpenAiReasoningEffort,
  type OpenAiResponsesTerminalStatus,
  type ProtocolChatMessage,
  type ReasoningRequestMode,
} from "./cloudProtocol";
import {
  applyStreamResponseFormat,
  isUnsupportedAnthropicPromptCacheOption,
  isUnsupportedAssistantReasoningOption,
  isUnsupportedPromptProgressOption,
  isUnsupportedStreamResponseFormat,
  isUnsupportedStreamUsageOption,
  isUnsupportedThinkingOption,
} from "./streamResponseFormat";
import { computeContextBudgets } from "./contextTrim";
import { isRetryableCloudErrorMessage } from "./cloudRetry";
import {
  createOpenAiChatAssistantReplayCollector,
  forbidsOpenAiThinkingToolChoice,
  isOpenAiCloudChatCompletions,
  projectOpenAiChatHistory,
  readOpenAiChatAssistantReplay,
  resolveKimiReasoningEffort,
  resolveOpenAiChatConnectionIdentity,
  resolveOpenAiCloudCapabilities,
  shouldProjectOpenAiThinkingHistory,
  supportsOpenAiThinkingToggle,
  type OpenAiChatAssistantReplay,
} from "./openAiChatReplay";
import { toError } from "./errorUtils";
import { classifyProviderRequestFailure, createProviderHttpError } from "./providerRequestFailure";
import { beginProviderUsageAttempt, tokenCount, type ProviderTokenUsage, type ProviderUsageOwner } from "./providerTokenUsage";
import { isNativeToolCompatibilityErrorMessage, isProviderCompatibilityErrorMessage, isRequiredToolChoiceCompatibilityErrorMessage, normalizeOpenAiNativeToolPreambles, PROVIDER_COMPATIBILITY_TAG } from "./providerCompatibility";
import { sanitizeAssistantDisplayContent } from "./sanitize";
import { createNativeToolRepetitionGuard } from "./nativeToolRepetition";
import { createReasoningRepetitionGuard, type ReasoningRepetition, type ReasoningRepetitionScope } from "./reasoningRepetition";
import {
  detectVisibleTextRepetition,
  type VisibleTextRepetitionMatch,
} from "./visibleTextRepetition";
import {
  countProviderOmittedVisualParts,
  digestVisualPayloadIdentities,
  visualPayloadIdentitiesFromContent,
  type VisualTransportRequestBinding,
  type VisualTransportReceipt,
} from "./visualContext";
import {
  ensureOmlxOutboundCacheCompatibility,
  hasNonLeadingMainDynamicSystemMessage,
  projectOmlxOutboundMessages,
} from "./omlxOutboundCacheCompatibility";

function emitStreamingConsole(
  source: "streaming" | "streamViaRustProxy",
  level: "info" | "warn",
  message: string,
  data?: unknown,
) {
  if (typeof window === "undefined") return;
  const writer = level === "warn" ? console.warn : console.log;
  if (data === undefined) {
    writer(`[${source}] ${message}`);
  } else {
    writer(`[${source}] ${message}`, data);
  }
}

function visibleRepetitionSamplePreview(content: string, cycleChars: number): string {
  const windowSize = Math.min(240, Math.max(80, cycleChars));
  return content.slice(-windowSize).replace(/\s+/g, " ").trim().slice(0, 160);
}

function createVisibleTextRepetitionError(match: VisibleTextRepetitionMatch): Error {
  const error = new Error(
    `STREAM_VISIBLE_TEXT_REPETITION: model repeated a ${match.cycleChars}-character visible cycle ` +
    `${match.repetitions} times without a tool call.`,
  );
  (error as Error & { code?: string }).code = "STREAM_VISIBLE_TEXT_REPETITION";
  return error;
}

/** Multimodal content parts (OpenAI-compatible). */
interface TextContentPart {
  type: "text";
  text: string;
}

interface ImageUrlContentPart {
  type: "image_url";
  image_url: { url: string };
}

type ContentPart = TextContentPart | ImageUrlContentPart;

/** Minimal message shape for the streaming layer (avoids circular import). */
interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[];
  runtimeTurnId?: string;
  runtimeVisualImageParts?: number;
  runtimeVisualPayloadDigest?: string;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
  reasoning_content?: string;
  reasoning?: string;
  providerAssistantReplay?: OpenAiChatAssistantReplay;
  providerToolCallId?: string;
  runtimeSystemOrigin?: string;
}

/** Flat connection params derived from AppConfig.local or AppConfig.cloud */
export interface StreamSettings {
  baseUrl: string;      // e.g. "http://127.0.0.1:8000/v1"
  apiKey: string;       // e.g. "ollama" / actual key
  model: string;
  apiProtocol?: CloudApiProtocol;
  apiFormat?: OpenAiApiFormat;
  authMode?: CloudAuthMode;
  tokenRef?: string;
  customHeaders?: string;
  sendSamplingParameters?: boolean;
  temperature?: number;
  topP?: number;
  disableResponseStorage?: boolean;
  reasoningEffort?: OpenAiReasoningEffort;
  reasoningRequest?: ReasoningRequestMode;
  localReasoningMode?: LocalReasoningMode;
  localReasoningEffort?: LocalReasoningEffort;
  thinkingBudgetTokens?: number;
  /** Provider capability discovered at Run admission. When true, replay the
   * provider's hidden assistant reasoning only to that provider across native
   * tool turns. It is never display or durable conversation content. */
  preserveAssistantReasoning?: boolean;
  toolProtocol?: CloudToolProtocol;
  contextLimit?: number; // total context window for the model (used to calculate max_tokens)
  provider?: string;    // "Ollama" | "LM Studio" | "OMLX" | "OpenAI" — controls SSE format
  useRustProxy?: boolean; // Route through Rust backend to bypass WebView/CORS transport limits.
}

export type OpenAiToolChoice =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; function: { name: string } };

export interface StreamRequestOptions {
  /** Exact owning Turn for provider-reported usage. */
  usageOwner?: ProviderUsageOwner;
  toolChoice?: OpenAiToolChoice;
  responseFormat?: Record<string, unknown>;
  /** Include stream_options: { include_usage: true } on OpenAI-compatible SSE requests (defaults true). */
  includeStreamUsage?: boolean;
  /** When true, omit max_tokens (OpenAI-compatible Chat Completions) and
   * max_output_tokens (OpenAI Responses API) so cloud providers use their
   * native model output ceiling. Anthropic still requires explicit max_tokens. */
  omitMaxTokens?: boolean;
  /** Opt out after an endpoint rejects oMLX's optional prefill telemetry. */
  includePromptProgress?: boolean;
  /** Opt out after an endpoint rejects provider-specific thinking request controls. */
  includeThinkingControl?: boolean;
  /** Opt out after an endpoint rejects replayed reasoning fields on assistant messages. */
  includeAssistantReasoningReplay?: boolean;
  /** Opt out after an Anthropic-compatible endpoint rejects cache_control breakpoints. */
  includeAnthropicPromptCache?: boolean;
  visualTransportBinding?: VisualTransportRequestBinding;
  timeoutMs?: number;
  /** Optional per-request guard for reasoning-only output before any semantic
   * text or tool call. This bounds one decision, not the task or stream wall
   * clock, and lets action-oriented runtimes recover with a tighter prompt.
   * null explicitly delegates active reasoning to the provider token budget;
   * undefined retains the legacy adapter character guard. */
  reasoningOnlyCharLimit?: number | null;
  /** Limit decoded reasoning before the first semantic body or tool action.
   * The clock begins on reasoning, not on dispatch or connection traffic. */
  reasoningOnlyTimeoutMs?: number;
  /** Optional live resolver for the reasoning-only budget. Callers re-derive it
   * from current lane concurrency and the remaining deadline, so a request
   * admitted alone is not judged by a solo budget after siblings join. */
  resolveReasoningOnlyTimeoutMs?: () => number | undefined;
  /** Charge only observed private decoding, in incremental milliseconds.
   * Queueing, prefill and subsequent tool argument generation are excluded. */
  onReasoningOnlyElapsedMs?: (elapsedMs: number) => void;
  /** Overall wait for a buffered native call when the transport has a
   * shorter, renewable inactivity deadline (Plan). */
  bufferedToolTimeoutMs?: number;
  /** Maximum post-reasoning silence window before a buffered native tool call
   * must flush or stop, preventing unclosed tool envelopes from stalling up to
   * bufferedToolTimeoutMs. */
  bufferedToolSilenceTimeoutMs?: number;
  /** Opt into private-channel repetition checks for this decision lane. */
  reasoningRepetitionScope?: ReasoningRepetitionScope;
  /** Bound visible prose before a structured action. Private reasoning
   * and tool arguments have independent guards. */
  actionOnlyCharLimit?: number;
  /** The caller already projected and budgeted the exact decision context.
   * Provider adapters must preserve those messages byte-for-byte and must not
   * replace them with an internally compacted fallback. */
  contextOwnership?: "caller" | "adapter";
}

/** A tool call accumulated from streaming deltas. */
export interface StreamedToolCall {
  index: number;
  id: string;
  name: string;
  arguments: string;  // accumulated JSON string
}

/** Result of a completed stream — includes both text and any tool calls. */
export interface StreamResult {
  content: string;
  /** Mirror-stripped model content retained for tool/options normalization. */
  actionableContent?: string;
  /** Content after reasoning/protocol mirror removal. Raw provider text remains in `content`. */
  semanticContent?: string;
  toolCalls: StreamedToolCall[];
  finishReason: "stop" | "length" | "tool_calls" | null;
  /** A client guard is distinct from a provider finish_reason. */
  clientStopReason?: "reasoning_char_limit" | "reasoning_only_timeout" | "reasoning_repetition" | "action_char_limit";
  reasoningRepetition?: ReasoningRepetition;
  reasoningContent?: string;
  reasoningField?: "reasoning_content" | "reasoning";
  /** Opaque Chat Completions history from a completed thinking response. */
  providerAssistantReplay?: OpenAiChatAssistantReplay;
  /** Provider returned a terminal response that violated the requested tool protocol. */
  protocolViolation?:
    | "required_tool_call_missing"
    | "required_function_call_mismatch"
    | "required_tool_call_not_available";
  /** Named tool requested by the runtime when a provider returned another tool. */
  protocolExpectedTool?: string;
  /** Tool names returned by the provider before the mismatched calls were quarantined. */
  protocolActualTools?: string[];
  /** Structured calls retained only for recovery targeting after quarantine. */
  protocolActualToolCalls?: StreamedToolCall[];
  /** Tools exposed by the active capability contract when returned calls were outside it. */
  protocolAllowedTools?: string[];
  /** Exact typed Plan envelope accepted as a transport fallback on the sole Plan submission surface. */
  protocolTransportAdaptation?: "typed_plan_text_envelope";
  /** The provider channel that carried the exact typed Plan envelope. */
  protocolTransportSource?: "content";
  usage?: ProviderTokenUsage;
  streamDiagnostics?: StreamSemanticDiagnostics;
  /** Receipt for the exact accepted request that produced this response. */
  visualTransportReceipt?: VisualTransportReceipt;
  /** Explicit terminal state reported by the OpenAI Responses API. */
  responseStatus?: OpenAiResponsesTerminalStatus;
  /** Provider reason when a Responses result ended before completion. */
  responseIncompleteReason?: string;
}

export type StreamMirrorKind =
  | "none"
  | "exact"
  | "normalized_exact"
  | "reasoning_prefix"
  | "content_prefix"
  | "near";

export interface StreamSemanticDiagnostics {
  rawContentChars: number;
  reasoningChars: number;
  semanticVisibleChars: number;
  mirrorKind: StreamMirrorKind;
  overlapRatio: number;
  contentHash: string | null;
  reasoningHash: string | null;
  normalizedContentHash: string | null;
  normalizedReasoningHash: string | null;
  firstSemanticVisibleElapsedMs: number | null;
  firstToolElapsedMs: number | null;
  bufferedToolSilenceTimeout?: boolean;
}

export interface SemanticStreamProgress extends Omit<StreamSemanticDiagnostics, "firstSemanticVisibleElapsedMs" | "firstToolElapsedMs" | "bufferedToolSilenceTimeout"> {
  rawContent: string;
  actionableContent: string;
  semanticContent: string;
}

const CROSS_CHANNEL_MIRROR_MIN_CHARS = 512;
const CROSS_CHANNEL_NEAR_MIRROR_RATIO = 0.92;

function hashDiagnosticText(value: string): string | null {
  if (!value) return null;
  // FNV-1a is intentionally non-cryptographic. It lets diagnostics compare
  // channels without persisting any hidden reasoning text.
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function normalizeMirrorText(value: string): string {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a.charCodeAt(index) === b.charCodeAt(index)) index += 1;
  return index;
}

function commonSuffixLength(a: string, b: string, prefixLength: number): number {
  const limit = Math.min(a.length, b.length) - prefixLength;
  let count = 0;
  while (
    count < limit &&
    a.charCodeAt(a.length - 1 - count) === b.charCodeAt(b.length - 1 - count)
  ) {
    count += 1;
  }
  return count;
}

/**
 * Separate provider transport text from user-visible progress.
 *
 * Some OpenAI-compatible servers emit reasoning in `reasoning_content` and,
 * when a thinking block never closes, replay that same transcript as
 * `content`. That recovery text must remain available for diagnostics but it
 * is neither a user-visible conclusion nor forward progress.
 */
export function analyzeSemanticStreamProgress(input: {
  content?: string | null;
  reasoningContent?: string | null;
}): SemanticStreamProgress {
  const rawContent = String(input.content || "");
  const reasoningContent = String(input.reasoningContent || "");
  const normalizedContent = normalizeMirrorText(rawContent);
  const normalizedReasoning = normalizeMirrorText(reasoningContent);
  const shorterLength = Math.min(rawContent.length, reasoningContent.length);
  const longerLength = Math.max(rawContent.length, reasoningContent.length);
  const eligibleForMirror = shorterLength >= CROSS_CHANNEL_MIRROR_MIN_CHARS;
  let mirrorKind: StreamMirrorKind = "none";
  let semanticCandidate = rawContent;
  let overlapRatio = 0;

  if (eligibleForMirror && rawContent === reasoningContent) {
    mirrorKind = "exact";
    semanticCandidate = "";
    overlapRatio = 1;
  } else if (
    eligibleForMirror &&
    normalizedContent &&
    normalizedContent === normalizedReasoning
  ) {
    mirrorKind = "normalized_exact";
    semanticCandidate = "";
    overlapRatio = 1;
  } else if (
    eligibleForMirror &&
    rawContent.startsWith(reasoningContent) &&
    reasoningContent.length / Math.max(1, rawContent.length) >= 0.8
  ) {
    mirrorKind = "reasoning_prefix";
    semanticCandidate = rawContent.slice(reasoningContent.length);
    overlapRatio = reasoningContent.length / Math.max(1, rawContent.length);
  } else if (
    eligibleForMirror &&
    reasoningContent.startsWith(rawContent) &&
    rawContent.length / Math.max(1, reasoningContent.length) >= 0.8
  ) {
    mirrorKind = "content_prefix";
    semanticCandidate = "";
    overlapRatio = rawContent.length / Math.max(1, reasoningContent.length);
  } else if (eligibleForMirror && longerLength > 0) {
    const prefixLength = commonPrefixLength(normalizedContent, normalizedReasoning);
    const suffixLength = commonSuffixLength(normalizedContent, normalizedReasoning, prefixLength);
    overlapRatio = Math.min(1, (prefixLength + suffixLength) / Math.max(1, Math.min(normalizedContent.length, normalizedReasoning.length)));
    const lengthRatio = Math.min(normalizedContent.length, normalizedReasoning.length) /
      Math.max(1, Math.max(normalizedContent.length, normalizedReasoning.length));
    if (overlapRatio >= CROSS_CHANNEL_NEAR_MIRROR_RATIO && lengthRatio >= 0.85) {
      mirrorKind = "near";
      semanticCandidate = "";
    }
  }

  const semanticContent = sanitizeAssistantDisplayContent(semanticCandidate).trim();
  return {
    rawContent,
    actionableContent: semanticCandidate,
    semanticContent,
    rawContentChars: rawContent.length,
    reasoningChars: reasoningContent.length,
    semanticVisibleChars: semanticContent.length,
    mirrorKind,
    overlapRatio: Math.round(overlapRatio * 1000) / 1000,
    contentHash: hashDiagnosticText(rawContent),
    reasoningHash: hashDiagnosticText(reasoningContent),
    normalizedContentHash: hashDiagnosticText(normalizedContent),
    normalizedReasoningHash: hashDiagnosticText(normalizedReasoning),
  };
}

export function extractProviderTokenUsage(payload: unknown): StreamResult["usage"] | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  const usage = (record.usage && typeof record.usage === "object"
    ? record.usage
    : record.usageMetadata && typeof record.usageMetadata === "object"
      ? record.usageMetadata
      : record) as Record<string, unknown>;
  const firstCount = (...values: unknown[]): number | undefined => {
    for (const value of values) {
      const count = tokenCount(typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value);
      if (count !== undefined) return count;
    }
    return undefined;
  };
  const baseInput = firstCount(
    usage.input_tokens,
    usage.prompt_tokens,
    usage.promptTokenCount,
    usage.prompt_eval_count,
    record.prompt_eval_count,
  );
  const baseOutput = firstCount(
    usage.output_tokens,
    usage.completion_tokens,
    usage.candidatesTokenCount,
    usage.eval_count,
    record.eval_count,
  );
  const gemini = record.usageMetadata === usage;
  if (baseInput === undefined || (baseOutput === undefined && !gemini)) return undefined;
  const anthropicCacheRead = firstCount(usage.cache_read_input_tokens);
  const anthropicCacheCreate = firstCount(usage.cache_creation_input_tokens);
  const inputTokens = baseInput + (anthropicCacheRead ?? 0) + (anthropicCacheCreate ?? 0) +
    (gemini ? firstCount(usage.toolUsePromptTokenCount) ?? 0 : 0);
  const outputTokens = (baseOutput ?? 0) + (gemini ? firstCount(usage.thoughtsTokenCount) ?? 0 : 0);
  const totalTokens = firstCount(
    usage.total_tokens,
    usage.totalTokenCount,
    record.total_tokens,
    inputTokens + outputTokens,
  );
  const inputDetails = usage.prompt_tokens_details ?? usage.input_tokens_details;
  const cacheCount = firstCount(
    inputDetails && typeof inputDetails === "object" ? (inputDetails as Record<string, unknown>).cached_tokens : undefined,
    usage.prompt_cache_hit_tokens,
    usage.cachedContentTokenCount,
    anthropicCacheRead,
  );
  return {
    inputTokens, outputTokens, totalTokens: totalTokens ?? inputTokens + outputTokens,
    ...(cacheCount !== undefined && cacheCount <= inputTokens
      ? { cachedInputTokens: cacheCount } : {}),
  };
}

const REASONING_ONLY_STREAM_GUARD_CHAR_LIMIT = 96_000;
const STREAM_NO_VISIBLE_PROGRESS_TIMEOUT_MS = 120_000;

export function isLocalProfile(settings: StreamSettings): boolean {
  if (settings.provider === "Ollama" || settings.provider === "LM Studio" || settings.provider === "OMLX") return true;
  const url = String(settings.baseUrl || "").toLowerCase();
  return url.includes("localhost") || url.includes("127.0.0.1") || url.includes("::1") || url.includes("ollama") || url.includes(":11434");
}

/** Provider capacity and client output guards share recovery, not provenance. */
export function isStreamOutputLimited(input: {
  readonly finishReason?: string | null;
  readonly clientStopReason?: StreamResult["clientStopReason"];
}): boolean {
  return input.finishReason === "length" ||
    input.clientStopReason === "reasoning_char_limit" ||
    input.clientStopReason === "reasoning_only_timeout" ||
    input.clientStopReason === "reasoning_repetition" ||
    input.clientStopReason === "action_char_limit";
}

/** Time-limits reasoning that has produced neither text nor a tool call.
 * The elapsed share of the budget is accumulated, so a budget that grows or
 * shrinks mid-stream (lane contention, deadline) rescales the remaining wait
 * instead of restarting or firing at a stale value. */
export function createReasoningOnlyTimer(
  timeoutMs: number | undefined,
  onTimeout: (reason?: "reasoning_budget" | "buffered_tool_silence") => void,
  options: {
    readonly resolveTimeoutMs?: () => number | undefined;
    readonly onElapsedMs?: (elapsedMs: number) => void;
    /** With native tools, the next delta can contain an entire buffered call.
     * Silence is bounded separately from observed reasoning. */
    readonly bufferedToolTimeoutMs?: number;
    /** Optional cap on silence after reasoning stops advancing while a tool
     * call may be buffered server-side, still bounded by bufferedToolTimeoutMs. */
    readonly bufferedToolSilenceTimeoutMs?: number;
    readonly now?: () => number;
  } = {},
) {
  const nowFn = options.now ?? Date.now;
  const validBudget = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
  const currentBudgetMs = () =>
    validBudget(options.resolveTimeoutMs?.()) ?? validBudget(timeoutMs);
  const bufferedToolTimeoutMs = validBudget(options.bufferedToolTimeoutMs);
  const bufferedToolSilenceTimeoutMs = validBudget(options.bufferedToolSilenceTimeoutMs);
  let lastReasoningChars = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  let lastUpdatedAt = 0;
  let consumedFraction = 0;
  let scheduledBudgetMs: number | undefined;
  let bufferedDeadlineAt = 0;
  let fired = false;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    started = false;
    lastReasoningChars = 0;
    lastUpdatedAt = 0;
    consumedFraction = 0;
    scheduledBudgetMs = undefined;
    bufferedDeadlineAt = 0;
  };
  const fire = (reason: "reasoning_budget" | "buffered_tool_silence" = "reasoning_budget") => {
    fired = true;
    clear();
    onTimeout(reason);
  };
  const armBufferedWait = (now: number) => {
    if (!bufferedToolTimeoutMs) return;
    if (!bufferedToolSilenceTimeoutMs) {
      timer = setTimeout(() => fire("reasoning_budget"), bufferedToolTimeoutMs);
      return;
    }
    if (timer !== undefined) clearTimeout(timer);
    const remainingTotal = Math.max(1, bufferedDeadlineAt - now);
    const delayMs = Math.min(remainingTotal, bufferedToolSilenceTimeoutMs);
    const isSilenceBound = bufferedToolSilenceTimeoutMs < remainingTotal;
    timer = setTimeout(() => fire(isSilenceBound ? "buffered_tool_silence" : "reasoning_budget"), delayMs);
  };
  const charge = (now: number, budgetMs: number) => {
    const elapsed = Math.max(0, now - lastUpdatedAt);
    if (elapsed > 0) options.onElapsedMs?.(elapsed);
    consumedFraction += elapsed / Math.max(scheduledBudgetMs ?? budgetMs, budgetMs);
    lastUpdatedAt = Math.max(lastUpdatedAt, now);
  };
  const arm = (budgetMs: number, armedAt: number) => {
    if (timer !== undefined) clearTimeout(timer);
    scheduledBudgetMs = budgetMs;
    const delayMs = Math.max(1, Math.ceil(Math.max(0, 1 - consumedFraction) * budgetMs));
    const dueAt = armedAt + delayMs;
    timer = setTimeout(() => {
      if (fired || !started) {
        timer = undefined;
        return;
      }
      const latest = currentBudgetMs() ?? budgetMs;
      const now = Math.max(nowFn(), dueAt);
      charge(now, latest);
      if (consumedFraction >= 1 - 1e-9) fire("reasoning_budget");
      else arm(latest, now);
    }, delayMs);
  };
  return {
    observe(input: {
      readonly reasoningChars: number;
      readonly visibleChars: number;
      readonly toolCalls: Iterable<StreamedToolCall>;
      readonly finished: boolean;
    }) {
      if (!options.resolveTimeoutMs && (!timeoutMs || !Number.isFinite(timeoutMs) || timeoutMs < 0)) return;
      const hasToolProgress = Array.from(input.toolCalls).some(call =>
        call.name.trim() || call.arguments.trim()
      );
      if (input.finished || input.visibleChars > 0 || hasToolProgress) {
        clear();
        return;
      }
      if (input.reasoningChars <= 0 || fired) return;
      // Some transports send nothing (or only usage/heartbeat frames) while
      // generating arguments. Only more reasoning can confirm a soft timeout.
      if (bufferedToolTimeoutMs && input.reasoningChars <= lastReasoningChars) return;
      lastReasoningChars = input.reasoningChars;
      const now = nowFn();
      if (!started) {
        const budgetMs = currentBudgetMs();
        if (budgetMs === undefined) return;
        started = true;
        lastUpdatedAt = now;
        consumedFraction = 0;
        if (bufferedToolTimeoutMs) {
          scheduledBudgetMs = budgetMs;
          bufferedDeadlineAt = now + bufferedToolTimeoutMs;
          armBufferedWait(now);
        } else {
          arm(budgetMs, now);
        }
        return;
      }
      const budgetMs = currentBudgetMs();
      if (budgetMs === undefined) return;
      charge(now, budgetMs);
      if (consumedFraction >= 1 - 1e-9) {
        fire("reasoning_budget");
        return;
      }
      if (bufferedToolTimeoutMs) {
        scheduledBudgetMs = budgetMs;
        if (bufferedToolSilenceTimeoutMs) armBufferedWait(now);
        return;
      }
      if (scheduledBudgetMs === undefined ||
          Math.abs(budgetMs - scheduledBudgetMs) >= Math.max(1, scheduledBudgetMs * 0.05)) {
        arm(budgetMs, lastUpdatedAt);
      } else {
        scheduledBudgetMs = Math.max(scheduledBudgetMs, budgetMs);
      }
    },
    clear,
  };
}

export function shouldStopReasoningOnlyStream(input: {
  reasoningChars: number;
  visibleChars: number;
  toolCallCount: number;
  settings?: StreamSettings;
  reasoningOnlyCharLimit?: number | null;
}): boolean {
  if (input.reasoningOnlyCharLimit === null) return false;
  const requestedLimit = Math.floor(
    Number(input.reasoningOnlyCharLimit) || 0,
  );
  const limit = requestedLimit > 0
    ? requestedLimit
    : input.settings && isLocalProfile(input.settings)
      ? 96_000
      : REASONING_ONLY_STREAM_GUARD_CHAR_LIMIT;
  return (
    input.reasoningChars >= limit &&
    input.visibleChars === 0 &&
    input.toolCallCount === 0
  );
}

export function shouldStopActionlessStream(input: {
  reasoningChars: number;
  visibleChars: number;
  toolCallCount: number;
  actionOnlyCharLimit?: number;
}): boolean {
  const limit = Math.max(0, Math.floor(
    Number(input.actionOnlyCharLimit) || 0,
  ));
  return limit > 0 &&
    input.toolCallCount === 0 &&
    input.visibleChars >= limit;
}

export function shouldStopNoVisibleStreamStall(input: {
  elapsedMs: number;
  visibleChars: number;
  toolCallCount: number;
  reasoningChars?: number;
}): boolean {
  return (
    input.elapsedMs >= STREAM_NO_VISIBLE_PROGRESS_TIMEOUT_MS &&
    input.visibleChars === 0 &&
    input.toolCallCount === 0 &&
    (input.reasoningChars || 0) === 0
  );
}

interface StreamCallbacks {
  onToken: (token: string) => void;
  onDone: (result: StreamResult) => void;
  onError: (err: Error) => void;
  /** Whole public text as decoded so far. This can shrink when protocol or
   * mirrored reasoning is recognized. Never carries tool argument deltas. */
  onPublicText?: (text: string) => void;
  /** Decoded channel lengths only. No content, arguments or protocol payload. */
  onOutputCounts?: (counts: { reasoningChars: number; answerChars: number }) => void;
  /** Local desktop only. The decoder owns this buffer until dispatch cleanup. */
  onLocalReasoningSource?: (read: () => string) => void;
  onToolStarted?: () => void;
  /** Presentation observer for a transport attempt. The returned callback
   * observes decoded model output, separate from connection bytes or pings. */
  onRequestDispatched?: (body: Record<string, unknown>, url: string, streamId?: string) => (() => void);
  readonly contextAudit?: ProviderContextAudit;
  /** Per-attempt diagnostics. Never consulted for stream control. */
  readonly auditClock?: { start: number; timing: ProviderDispatchTiming };
  /** Adapter-internal observer for the current wire response's usage. */
  onUsageReceipt?: (usage: ProviderTokenUsage) => void;
  onLifecycle?: (event: {
    phase: "stream_started" | "first_chunk" | "chunk_progress" | "prompt_progress" | "model_progress" | "no_chunk_progress_warning" | "stream_done" | "stream_error" | "stream_cancelled" | "response_format_downgraded" | "optional_field_downgraded";
    streamId?: string;
    elapsedMs?: number;
    chunkCount?: number;
    byteCount?: number;
    status?: string;
    error?: string;
    processedTokens?: number;
    totalTokens?: number;
    cachedTokens?: number;
    percent?: number;
  }) => void;
}

function reportOutputCounts(callbacks: StreamCallbacks, progress: SemanticStreamProgress): void {
  if (!callbacks.onOutputCounts) return;
  try {
    callbacks.onOutputCounts({ reasoningChars: progress.reasoningChars, answerChars: progress.semanticVisibleChars });
  } catch { /* A presentation observer cannot interrupt decoding. */ }
}

/**
 * Determine the initial max_tokens based on context limit.
 * Reuses the same output budget as the context compactor so input/output
 * budgets stay aligned for local models.
 */
export function computeInitialMaxTokens(contextLimit?: number): number {
  if (!contextLimit) return 4096;
  return Math.max(4096, computeContextBudgets(contextLimit).outputBudget);
}

/** Parse a provider HTTP 400/422 error rejecting an oversized output token cap
 * and return a safe lower max_tokens limit to retry, or null if unrelated. */
export function parseProviderMaxTokensExceededLimit(
  errorMessage: string,
  currentMaxTokens: number,
): number | null {
  if (!Number.isFinite(currentMaxTokens) || currentMaxTokens <= 1_024) return null;
  if (!/(?:max_tokens|max_output_tokens|max_completion_tokens|maxOutputTokens|output\s+tokens?|completion\s+tokens?)/i.test(errorMessage)) {
    return null;
  }
  if (!/(?:range|at most|maximum|exceed|too large|<=|>|less than or equal|must be|invalid|limit|supported)/i.test(errorMessage)) {
    return null;
  }
  if (/maximum context length|context_length_exceeded|prompt is too long|input\s+tokens?/i.test(errorMessage)) {
    return null;
  }
  const rangeMatch = errorMessage.match(/\[\s*\d+\s*,\s*(\d+)\s*\]/);
  if (rangeMatch) {
    const upper = Number(rangeMatch[1]);
    if (Number.isInteger(upper) && upper >= 512 && upper < currentMaxTokens) {
      return upper;
    }
  }
  const limitMatch = errorMessage.match(
    /(?:at most|maximum(?:\s+(?:allowed|value|is|of|limit)){0,2}|max(?:imum)?(?:\s+(?:output|completion))?\s+tokens?(?:\s+(?:is|of))?|cannot\s+exceed|exceeds?(?:\s+the)?(?:\s+(?:maximum|limit))?(?:\s+of)?|must\s+be\s+(?:<=|less\s+than\s+or\s+equal\s+to)|<=|>)\s*[:=]?\s*(\d+)/i,
  );
  if (limitMatch) {
    const upper = Number(limitMatch[1]);
    if (Number.isInteger(upper) && upper >= 512 && upper < currentMaxTokens) {
      return upper;
    }
  }
  if (currentMaxTokens > 16_384) return 16_384;
  if (currentMaxTokens > 8_192) return 8_192;
  if (currentMaxTokens > 4_096) return 4_096;
  return null;
}

// ── Multimodal Content Helpers ───────────────────────────────────────

/** Extract text from content (string or multimodal array). */
function extractTextContent(content: string | ContentPart[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((p): p is TextContentPart => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

function hasImageContent(content: string | ContentPart[]): boolean {
  return Array.isArray(content) && content.some((part) => part.type === "image_url");
}

/**
 * 提取 OpenAI 兼容接口里可能出现的文本字段。
 * LM Studio / MLX 的部分 Qwen thinking 模型会返回非标准字段，
 * 比如 reasoning，而不是 reasoning_content。
 */
function extractTextLike(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object") return "";
      const item = part as { text?: unknown; content?: unknown };
      return typeof item.text === "string"
        ? item.text
        : typeof item.content === "string"
          ? item.content
          : "";
    })
    .join("");
}

type OpenAiCompatibleContentMode = "delta" | "cumulative" | "none";
type OpenAiCompatibleReasoningField = "reasoning_content" | "reasoning" | "thinking" | "thought";

function extractFirstTextField(
  source: Record<string, unknown> | undefined,
  fields: OpenAiCompatibleReasoningField[],
): { text: string; field: OpenAiCompatibleReasoningField | null } {
  if (!source) return { text: "", field: null };
  for (const field of fields) {
    const text = extractTextLike(source[field]);
    if (text) return { text, field };
  }
  return { text: "", field: null };
}

function normalizeReasoningFieldForHistory(
  field: OpenAiCompatibleReasoningField | null,
): "reasoning_content" | "reasoning" | null {
  if (field === "reasoning_content" || field === "reasoning") return field;
  return null;
}

export function extractStreamPromptProgress(payload: unknown): {
  processedTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  percent?: number;
} | null {
  if (!payload || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown>;
  const pp = root.prompt_progress && typeof root.prompt_progress === "object"
    ? root.prompt_progress as Record<string, unknown>
    : root.prefill_progress && typeof root.prefill_progress === "object"
      ? root.prefill_progress as Record<string, unknown>
      : undefined;
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const processedTokens = num(pp?.processed ?? pp?.processed_tokens ?? root.processed_tokens);
  const totalTokens = num(pp?.total ?? pp?.total_tokens ?? root.prompt_total_tokens);
  const cachedTokens = num(pp?.cache ?? pp?.cached ?? pp?.cached_tokens ?? root.cached_tokens);
  const percent = num(pp?.percent ?? pp?.progress ?? root.prompt_percent);
  if (processedTokens === undefined && totalTokens === undefined && percent === undefined) {
    return null;
  }
  return {
    ...(processedTokens !== undefined ? { processedTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(percent !== undefined ? { percent } : {}),
  };
}

function extractOpenAiCompatibleDelta(payload: unknown): {
  content: string;
  contentMode: OpenAiCompatibleContentMode;
  reasoning: string;
  reasoningMode: OpenAiCompatibleContentMode;
  reasoningField: "reasoning_content" | "reasoning" | null;
  finishReason: "stop" | "length" | "tool_calls" | null;
  providerTerminal: boolean;
  toolCalls: unknown[];
} {
  if (!payload || typeof payload !== "object") {
    return { content: "", contentMode: "none", reasoning: "", reasoningMode: "none", reasoningField: null, finishReason: null, providerTerminal: false, toolCalls: [] };
  }

  const root = payload as Record<string, unknown>;
  const choice = Array.isArray(root.choices) ? root.choices[0] as Record<string, unknown> | undefined : undefined;
  const delta = choice?.delta && typeof choice.delta === "object"
    ? choice.delta as Record<string, unknown>
    : undefined;
  const message = choice?.message && typeof choice.message === "object"
    ? choice.message as Record<string, unknown>
    : undefined;
  const nativeMessage = root.message && typeof root.message === "object"
    ? root.message as Record<string, unknown>
    : undefined;
  const source = delta ?? message ?? nativeMessage ?? root;
  const deltaContent = extractTextLike(delta?.content ?? delta?.text);
  const messageContent = extractTextLike(
    message?.content ??
      message?.text ??
      nativeMessage?.content ??
      nativeMessage?.text,
  );
  const rootContent = extractTextLike(root.content ?? root.text ?? root.response);
  const content = deltaContent || messageContent || rootContent;
  const reasoningFields: OpenAiCompatibleReasoningField[] = ["reasoning_content", "reasoning", "thinking", "thought"];
  const deltaReasoning = extractFirstTextField(delta, reasoningFields);
  const messageReasoning = extractFirstTextField(
    message ?? nativeMessage,
    reasoningFields,
  );
  const rootReasoning = extractFirstTextField(root, reasoningFields);
  const reasoning = deltaReasoning.text || messageReasoning.text || rootReasoning.text;
  const rawReasoningField = deltaReasoning.text
    ? deltaReasoning.field
    : messageReasoning.text
      ? messageReasoning.field
      : rootReasoning.field;
  const rawFinishReason = choice?.finish_reason ?? root.done_reason;
  const normalizedFinishReason = rawFinishReason === "length" || rawFinishReason === "tool_calls" || rawFinishReason === "stop"
    ? rawFinishReason
    : root.done === true
      ? "stop"
      : null;
  const toolCalls = Array.isArray(source.tool_calls)
    ? source.tool_calls.map((entry, index) => {
        if (!entry || typeof entry !== "object") return entry;
        const call = entry as Record<string, unknown>;
        const fn = call.function && typeof call.function === "object"
          ? call.function as Record<string, unknown>
          : null;
        if (!fn) return entry;
        const args = fn.arguments;
        return {
          ...call,
          index: Number.isFinite(Number(call.index))
            ? Number(call.index)
            : index,
          function: {
            ...fn,
            arguments: typeof args === "string"
              ? args
              : args == null ? (delta ? "" : "{}") : JSON.stringify(args),
          },
        };
      })
    : [];

  return {
    content,
    contentMode:
      deltaContent || (nativeMessage && messageContent)
        ? "delta"
        : content
          ? "cumulative"
          : "none",
    reasoning,
    reasoningMode:
      deltaReasoning.text || (nativeMessage && messageReasoning.text)
        ? "delta"
        : reasoning
          ? "cumulative"
          : "none",
    reasoningField: normalizeReasoningFieldForHistory(rawReasoningField),
    finishReason: toolCalls.length > 0
      ? "tool_calls"
      : normalizedFinishReason,
    providerTerminal: normalizedFinishReason !== null,
    toolCalls,
  };
}

function resolveOpenAiCompatibleDeltaText(
  content: string,
  contentMode: OpenAiCompatibleContentMode,
  emittedText: string,
): { delta: string; emittedText: string } {
  if (!content) return { delta: "", emittedText };
  if (contentMode !== "cumulative") {
    return { delta: content, emittedText: emittedText + content };
  }
  if (content === emittedText) return { delta: "", emittedText };
  if (content.startsWith(emittedText)) {
    return { delta: content.slice(emittedText.length), emittedText: content };
  }
  return { delta: content, emittedText: emittedText + content };
}

function resolveOpenAiCompatibleTextDelta(
  extracted: ReturnType<typeof extractOpenAiCompatibleDelta>,
  emittedText: string,
): { delta: string; emittedText: string } {
  return resolveOpenAiCompatibleDeltaText(extracted.content, extracted.contentMode, emittedText);
}

function resolveOpenAiCompatibleReasoningDelta(
  extracted: ReturnType<typeof extractOpenAiCompatibleDelta>,
  emittedReasoning: string,
): { delta: string; emittedText: string } {
  return resolveOpenAiCompatibleDeltaText(extracted.reasoning, extracted.reasoningMode, emittedReasoning);
}

/** Extract base64 images from multimodal content array (without data URL prefix). */
function extractBase64Images(content: string | ContentPart[]): string[] {
  if (typeof content === "string") return [];
  return content
    .filter((p): p is ImageUrlContentPart => p.type === "image_url")
    .map((p) => {
      const url = p.image_url.url;
      // Strip data:image/xxx;base64, prefix for Ollama
      const base64Match = url.match(/^data:image\/[^;]+;base64,(.+)$/);
      return base64Match ? base64Match[1] : url;
    });
}

function messageReasoningForApi(m: ChatMessage): Record<string, string> {
  if (m.role !== "assistant") return {};
  const reasoningContent = typeof m.reasoning_content === "string" ? m.reasoning_content.trim() : "";
  if (reasoningContent) return { reasoning_content: reasoningContent };
  const reasoning = typeof m.reasoning === "string" ? m.reasoning.trim() : "";
  return reasoning ? { reasoning } : {};
}

/** Map a ChatMessage to the provider-specific format for the API request body. */
function mapMessageForApi(
  m: ChatMessage,
  isOllama: boolean,
  options: { includeAssistantReasoning?: boolean } = {},
): Record<string, unknown> {
  const isMultimodal = Array.isArray(m.content);
  const assistantReasoning = options.includeAssistantReasoning ? messageReasoningForApi(m) : {};

  if (m.role === "tool") {
    return { role: "tool", content: extractTextContent(m.content), ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}) };
  }

  if (m.role === "assistant" && m.tool_calls) {
    return {
      role: "assistant",
      content: extractTextContent(m.content) || "",
      ...assistantReasoning,
      tool_calls: m.tool_calls.map((tc) => ({
        id: tc.id, type: tc.type,
        function: {
          name: tc.function.name,
          arguments: typeof tc.function.arguments === "string"
            ? tc.function.arguments
            : JSON.stringify(tc.function.arguments ?? {}),
        },
      })),
    };
  }

  // User / system messages — handle multimodal
  if (isOllama && isMultimodal) {
    // Ollama format: { role, content: "text", images: ["base64", ...] }
    const images = extractBase64Images(m.content);
    return {
      role: m.role,
      content: extractTextContent(m.content),
      ...(images.length > 0 ? { images } : {}),
    };
  }

  if (isMultimodal && !hasImageContent(m.content)) {
    return { role: m.role, content: extractTextContent(m.content), ...assistantReasoning };
  }

  // OpenAI-compatible: pass content as-is (string or multimodal array)
  return { role: m.role, content: typeof m.content === "string" ? m.content : m.content, ...assistantReasoning };
}

function mapOpenAiChatMessages(
  messages: ChatMessage[],
  settings: StreamSettings,
  nativeTools: boolean,
  convertToolRole = false,
  includeAssistantReasoningReplay = true,
): Record<string, unknown>[] {
  if (shouldProjectOpenAiThinkingHistory(messages, settings)) {
    return projectOpenAiChatHistory(messages, {
      connectionIdentity: resolveOpenAiChatConnectionIdentity(settings),
      model: settings.model,
      nativeTools: nativeTools && !convertToolRole,
      includeReasoning: settings.reasoningRequest !== "off" && includeAssistantReasoningReplay !== false,
      strictThinkingHistory: resolveOpenAiCloudCapabilities(settings).projectsThinkingHistory,
      normalizeNativeMessages: normalizeOpenAiNativeToolPreambles,
      mapMessage: (message) => mapMessageForApi(message, false),
    });
  }
  return normalizeOpenAiNativeToolPreambles(messages.map((message) => {
    const mapped = mapMessageForApi(message, false, {
      includeAssistantReasoning: settings.preserveAssistantReasoning === true && includeAssistantReasoningReplay !== false,
    });
    return convertToolRole && mapped.role === "tool"
      ? { role: "user", content: mapped.content }
      : mapped;
  }));
}

function openAiStreamReplayResult(
  collector: ReturnType<typeof createOpenAiChatAssistantReplayCollector> | undefined,
  content: string,
  reasoningContent: string,
  toolCalls: ReadonlyMap<number, StreamedToolCall>,
  clientStopReason: StreamResult["clientStopReason"],
): Pick<StreamResult, "providerAssistantReplay"> {
  if (!collector || clientStopReason) return {};
  const calls = [...toolCalls.values()]
    .sort((left, right) => left.index - right.index)
    .map(({ id, name, arguments: args }) => ({ id, name, arguments: args }));
  const replay = collector.complete(content, reasoningContent, calls);
  return replay ? { providerAssistantReplay: replay } : {};
}

function visualPayloadIdentity(value: unknown, rawBase64 = false): string | null {
  const text = String(value || "").trim();
  if (!text) return null;
  const dataUrl = text.match(/^data:image\/[^;]+;base64,(.+)$/s);
  if (dataUrl) return `base64:${dataUrl[1]}`;
  if (/^https?:\/\//i.test(text)) return `url:${text}`;
  return rawBase64 ? `base64:${text}` : null;
}

function visualPayloadIdentitiesFromMessage(message: ChatMessage): string[] {
  return visualPayloadIdentitiesFromContent(message.content);
}

function latestLogicalVisualPayload(
  messages: ChatMessage[],
  binding?: VisualTransportRequestBinding,
): {
  identities: string[];
  omittedParts: number;
} {
  if (binding) {
    // Exact runtime ownership disables the historical fallback entirely. A
    // missing/compacted current payload must produce a failed receipt, never
    // borrow an older Turn's screenshot.
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (
        message.role !== "user" ||
        String(message.runtimeTurnId || "").trim() !== binding.owner.turnId
      ) continue;
      return {
        identities: visualPayloadIdentitiesFromMessage(message),
        omittedParts: countProviderOmittedVisualParts([message]),
      };
    }
    return { identities: [], omittedParts: 0 };
  }
  // Bind the receipt to the newest visual-bearing logical message. An image
  // left in history must never make a newer image that was dropped during
  // provider serialization look delivered.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const identities = visualPayloadIdentitiesFromMessage(message);
    const omittedParts = countProviderOmittedVisualParts([message]);
    if (identities.length > 0 || omittedParts > 0) return { identities, omittedParts };
  }
  return { identities: [], omittedParts: 0 };
}

function collectSerializedVisualPayloadIdentities(
  value: unknown,
  output: string[] = [],
  seen = new Set<object>(),
): string[] {
  if (!value || typeof value !== "object") return output;
  if (seen.has(value as object)) return output;
  seen.add(value as object);
  if (Array.isArray(value)) {
    value.forEach((item) => collectSerializedVisualPayloadIdentities(item, output, seen));
    return output;
  }

  const record = value as Record<string, unknown>;
  const type = String(record.type || "").toLowerCase();
  if (type === "image_url" || type === "input_image") {
    const imageUrl = typeof record.image_url === "string"
      ? record.image_url
      : (record.image_url as Record<string, unknown> | undefined)?.url;
    const identity = visualPayloadIdentity(imageUrl);
    if (identity) output.push(identity);
  }
  if (type === "image") {
    const source = record.source as Record<string, unknown> | undefined;
    const sourceType = String(source?.type || "").toLowerCase();
    const identity = sourceType === "base64"
      ? visualPayloadIdentity(source?.data, true)
      : visualPayloadIdentity(source?.url);
    if (identity) output.push(identity);
  }
  const inlineData = (record.inlineData || record.inline_data) as Record<string, unknown> | undefined;
  if (inlineData && typeof inlineData.data === "string") {
    const identity = visualPayloadIdentity(inlineData.data, true);
    if (identity) output.push(identity);
  }
  if (Array.isArray(record.images)) {
    for (const image of record.images) {
      const identity = visualPayloadIdentity(image, true);
      if (identity) output.push(identity);
    }
  }
  for (const [key, child] of Object.entries(record)) {
    if (
      key === "image_url" ||
      key === "source" ||
      key === "inlineData" ||
      key === "inline_data" ||
      key === "images"
    ) continue;
    collectSerializedVisualPayloadIdentities(child, output, seen);
  }
  return output;
}

function countCurrentSerializedVisualParts(
  logicalIdentities: string[],
  body: Record<string, unknown>,
): number {
  const serializedCounts = new Map<string, number>();
  for (const identity of collectSerializedVisualPayloadIdentities(body)) {
    serializedCounts.set(identity, (serializedCounts.get(identity) || 0) + 1);
  }
  let matched = 0;
  for (const identity of logicalIdentities) {
    const remaining = serializedCounts.get(identity) || 0;
    if (remaining <= 0) continue;
    serializedCounts.set(identity, remaining - 1);
    matched += 1;
  }
  return matched;
}

function buildVisualTransportReceipt(
  messages: ChatMessage[],
  body: Record<string, unknown>,
  protocol: string,
  binding?: VisualTransportRequestBinding,
): VisualTransportReceipt {
  const currentVisual = latestLogicalVisualPayload(messages, binding);
  const logicalImageParts = currentVisual.identities.length > 0
    ? currentVisual.identities.length
    : binding && currentVisual.omittedParts >= binding.expectedImageParts
    ? binding.expectedImageParts
    : 0;
  const serializedImageParts = countCurrentSerializedVisualParts(currentVisual.identities, body);
  const providerOmittedParts = currentVisual.omittedParts;
  const omittedImageParts = Math.max(
    providerOmittedParts,
    logicalImageParts - serializedImageParts,
  );
  return {
    protocol,
    requestAccepted: true,
    ...(binding
      ? {
          owner: { ...binding.owner },
          expectedImageParts: binding.expectedImageParts,
          payloadDigest: currentVisual.identities.length > 0
            ? digestVisualPayloadIdentities(currentVisual.identities)
            : logicalImageParts > 0
            ? binding.payloadDigest
            : digestVisualPayloadIdentities([]),
        }
      : {}),
    logicalImageParts,
    serializedImageParts,
    omittedImageParts,
    ...(providerOmittedParts > 0
      ? { omissionReason: "provider_unsupported" }
      : omittedImageParts > 0
      ? { omissionReason: "serialization_omitted_images" }
      : {}),
  };
}

function attachVisualTransportReceipt(
  result: StreamResult,
  messages: ChatMessage[],
  body: Record<string, unknown>,
  protocol: string,
  binding?: VisualTransportRequestBinding,
): StreamResult {
  return {
    ...result,
    visualTransportReceipt: buildVisualTransportReceipt(messages, body, protocol, binding),
  };
}

function buildOllamaOptions(settings: StreamSettings, maxTokens: number): Record<string, unknown> {
  return {
    num_predict: maxTokens,
    ...(settings.contextLimit ? { num_ctx: settings.contextLimit } : {}),
  };
}

// ── Provider Detection ──────────────────────────────────────────────

function isOllamaProvider(settings: StreamSettings): boolean {
  if (settings.provider === "Ollama") return true;
  // Fallback: detect from URL
  const url = settings.baseUrl.toLowerCase();
  return url.includes("ollama") || url.includes(":11434");
}

function isAnthropicProvider(settings: StreamSettings): boolean {
  return normalizeCloudProtocol(settings.apiProtocol) === "anthropic";
}

function isGeminiProvider(settings: StreamSettings): boolean {
  return normalizeCloudProtocol(settings.apiProtocol) === "gemini";
}

export function isOmlxProvider(settings: StreamSettings): boolean {
  return String(settings.provider || "").trim().toLowerCase() === "omlx";
}

function isMuseGlimmerModel(model: string | undefined): boolean {
  return /muse[-_\s]?glimmer/i.test(String(model || "").trim());
}

/** oMLX currently corrupts Muse-Glimmer output when response_format is attached. */
export function omitsStructuredOutputResponseFormat(
  settings: Pick<StreamSettings, "provider" | "model">,
): boolean {
  return isOmlxProvider(settings as StreamSettings) && isMuseGlimmerModel(settings.model);
}

export function buildOllamaReasoningRequestExtras(
  settings: StreamSettings,
  includeThinkingControl = true,
): Record<string, unknown> {
  if (!includeThinkingControl || !isOllamaProvider(settings)) return {};
  if (settings.reasoningRequest === "off") {
    return settings.localReasoningMode === "off" ? { think: false } : {};
  }
  if (settings.localReasoningEffort && settings.localReasoningEffort !== "auto") {
    return {
      think: settings.localReasoningEffort === "xhigh"
        ? "high"
        : settings.localReasoningEffort,
    };
  }
  if (settings.localReasoningMode === "on") {
    return { think: true };
  }
  return {};
}

export function buildOpenAiCompatibleReasoningRequestExtras(
  settings: StreamSettings,
  maxOutputTokens: number,
  includeThinkingControl = true,
): Record<string, unknown> {
  if (!includeThinkingControl) return {};
  const kimiEffort = resolveKimiReasoningEffort(settings);
  if (kimiEffort) {
    return { reasoning_effort: kimiEffort };
  }
  if (supportsOpenAiThinkingToggle(settings)) {
    return settings.reasoningRequest === "off" ? { thinking: { type: "disabled" } } : {};
  }
  if (!isOmlxProvider(settings)) {
    if (settings.reasoningRequest === "off") {
      return settings.localReasoningMode === "off"
        ? { chat_template_kwargs: { enable_thinking: false } }
        : {};
    }
    const extras: Record<string, unknown> = {};
    if (settings.localReasoningMode === "on") {
      extras.chat_template_kwargs = { enable_thinking: true };
    }
    if (settings.localReasoningEffort && settings.localReasoningEffort !== "auto") {
      extras.reasoning_effort = settings.localReasoningEffort;
    }
    return extras;
  }
  // oMLX exposes this as a documented ChatCompletionRequest capability. Do
  // not send it to arbitrary OpenAI-compatible endpoints: many reject
  // unknown top-level request keys.
  if (settings.reasoningRequest === "off") {
    // Some thinking-capable templates accept enable_thinking=false but still
    // preserve their model default (and qwen4_moe pops enable_thinking when a
    // model profile pre-sets reasoning_effort). Sending thinking_budget=0,
    // reasoning_effort="off", and enable_thinking=false keeps off deterministic.
    return {
      thinking_budget: 0,
      reasoning_effort: "off",
      chat_template_kwargs: { enable_thinking: false },
    };
  }
  const extras: Record<string, unknown> = {};
  // "auto" means the selected model/provider owns its advertised default.
  // Sending a positive budget here would force thinking on models whose OMLX
  // metadata declares thinking_default=false.
  if (
    typeof settings.thinkingBudgetTokens === "number" &&
    Number.isFinite(settings.thinkingBudgetTokens) &&
    settings.thinkingBudgetTokens > 0
  ) {
    const maxBudget = Math.max(128, Math.floor(Number(maxOutputTokens) * 0.8));
    extras.thinking_budget = Math.max(128, Math.min(Math.floor(settings.thinkingBudgetTokens), maxBudget));
  } else if (settings.reasoningRequest === "explicit") {
    const budget = Math.floor(Number(maxOutputTokens) / 2);
    if (Number.isFinite(budget) && budget > 0) {
      extras.thinking_budget = budget;
    }
  }
  if (settings.localReasoningMode === "on") {
    extras.chat_template_kwargs = { enable_thinking: true };
  }
  if (settings.localReasoningEffort && settings.localReasoningEffort !== "auto") {
    extras.reasoning_effort = settings.localReasoningEffort;
  }
  return extras;
}

function isOpenAiResponsesApi(settings: StreamSettings): boolean {
  return !isAnthropicProvider(settings) && !isGeminiProvider(settings) && resolveEffectiveCloudApiFormat({
    protocol: settings.apiProtocol,
    apiFormat: settings.apiFormat,
    authMode: settings.authMode,
  }) === "responses";
}

function shouldSendNativeTools(settings: StreamSettings): boolean {
  return normalizeCloudToolProtocol(settings.toolProtocol) !== "xml";
}

function shouldAttachOpenAiToolChoice(
  settings: StreamSettings,
  tools: ToolDefinition[] | undefined,
  toolChoice: OpenAiToolChoice | undefined,
  minimalCompatibilityMode = false,
): boolean {
  if (!toolChoice || minimalCompatibilityMode) return false;
  if (!tools || tools.length === 0) return false;
  if (settings.reasoningRequest !== "off" && forbidsOpenAiThinkingToolChoice(settings, toolChoice)) return false;
  return !isOllamaProvider(settings) &&
    !isAnthropicProvider(settings) &&
    !isGeminiProvider(settings) &&
    shouldSendNativeTools(settings);
}

function applyOpenAiToolChoice(
  body: Record<string, unknown>,
  settings: StreamSettings,
  tools: ToolDefinition[] | undefined,
  toolChoice: OpenAiToolChoice | undefined,
  minimalCompatibilityMode = false,
): void {
  if (!shouldAttachOpenAiToolChoice(settings, tools, toolChoice, minimalCompatibilityMode)) return;
  body.tool_choice = toolChoice;
}

function isTranscriptCompatibilityRequest(messages: ChatMessage[]): boolean {
  return messages.some((message) =>
    typeof message.content === "string"
    && message.content.includes(PROVIDER_COMPATIBILITY_TAG)
    && message.content.includes("transcript_mode=true"),
  );
}

function isXmlProviderCompatibilityRequest(messages: ChatMessage[]): boolean {
  return messages.some((message) =>
    typeof message.content === "string"
    && message.content.includes(PROVIDER_COMPATIBILITY_TAG)
    && message.content.includes("native_tools_disabled=true"),
  );
}

function createAbortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function createOpenAiResponsesFailureError(payload: unknown): Error {
  const terminal = resolveOpenAiResponsesTerminalState(payload);
  const error = new Error(
    `OPENAI_RESPONSES_FAILED: ${terminal.error || "The provider returned a failed Responses result."}`,
  );
  (error as Error & { code?: string }).code = "OPENAI_RESPONSES_FAILED";
  return error;
}

function isRecoverableRustStreamReadError(message: string): boolean {
  const normalized = String(message || "").toLowerCase();
  return (
    normalized.includes("流读取错误") ||
    normalized.includes("error decoding response body") ||
    normalized.includes("error reading a body from connection") ||
    normalized.includes("error reading response body") ||
    normalized.includes("connection closed before message completed") ||
    normalized.includes("unexpected eof") ||
    normalized.includes("incomplete chunked encoding") ||
    normalized.includes("premature eof") ||
    normalized.includes("premature close") ||
    normalized === "terminated"
  );
}

function shouldRetryRustStreamAsNonStreaming(settings: StreamSettings, errorMessage: string): boolean {
  return (
    settings.useRustProxy === true &&
    !settings.apiProtocol &&
    !isOllamaProvider(settings) &&
    !isAnthropicProvider(settings) &&
    !isOpenAiResponsesApi(settings) &&
    isRecoverableRustStreamReadError(errorMessage)
  );
}

function isRecoverableFrontendTransportError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err || "");
  const normalized = message.toLowerCase();
  return (
    normalized.includes("load failed") ||
    normalized.includes("failed to fetch") ||
    normalized.includes("networkerror") ||
    normalized.includes("network request failed") ||
    normalized.includes("incomplete chunked encoding") ||
    normalized.includes("connection closed before message completed") ||
    normalized.includes("unexpected eof") ||
    normalized.includes("premature eof") ||
    normalized.includes("premature close") ||
    normalized === "terminated"
  );
}

function extractOpenAiChatCompletionToolCalls(payload: unknown): StreamedToolCall[] {
  if (!payload || typeof payload !== "object") return [];
  const choices = (payload as { choices?: unknown }).choices;
  const choice = Array.isArray(choices) ? choices[0] as { message?: unknown } | undefined : undefined;
  const message = choice?.message && typeof choice.message === "object"
    ? choice.message as { tool_calls?: unknown }
    : undefined;
  const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];

  return toolCalls.map((toolCall, index) => {
    const call = toolCall && typeof toolCall === "object"
      ? toolCall as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }
      : {};
    const rawArguments = call.function?.arguments;
    return {
      index,
      id: typeof call.id === "string" && call.id.trim() ? call.id : `nonstream_call_${index + 1}`,
      name: typeof call.function?.name === "string" && call.function.name.trim()
        ? call.function.name
        : `unknown_tool_${index + 1}`,
      arguments: typeof rawArguments === "string"
        ? rawArguments
        : JSON.stringify(rawArguments ?? {}),
    };
  });
}

function extractOpenAiResponsesToolCalls(payload: unknown): StreamedToolCall[] {
  const calls: StreamedToolCall[] = [];
  const visited = new Set<unknown>();

  const visit = (value: unknown) => {
    if (!value || typeof value !== "object" || visited.has(value)) return;
    visited.add(value);

    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }

    const item = value as Record<string, unknown>;
    const type = typeof item.type === "string" ? item.type : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const rawArguments = item.arguments ?? item.input;
    const looksLikeFunctionCall =
      type === "function_call" ||
      type === "tool_call" ||
      (name && Object.prototype.hasOwnProperty.call(item, "arguments"));

    if (looksLikeFunctionCall && name) {
      const index = calls.length;
      const callId =
        typeof item.call_id === "string" && item.call_id.trim()
          ? item.call_id
          : typeof item.id === "string" && item.id.trim()
          ? item.id
          : `responses_call_${index + 1}`;
      calls.push({
        index,
        id: callId,
        name,
        arguments: typeof rawArguments === "string"
          ? rawArguments
          : JSON.stringify(rawArguments ?? {}),
      });
      return;
    }

    Object.values(item).forEach(visit);
  };

  visit(payload);
  return calls;
}

function extractOpenAiChatCompletionFinishReason(payload: unknown): StreamResult["finishReason"] {
  if (!payload || typeof payload !== "object") return "stop";
  const choices = (payload as { choices?: unknown }).choices;
  const choice = Array.isArray(choices) ? choices[0] as { finish_reason?: unknown } | undefined : undefined;
  const raw = choice?.finish_reason;
  if (raw === "length" || raw === "tool_calls" || raw === "stop") return raw;
  if (raw === "function_call") return "tool_calls";
  return "stop";
}

function extractOpenAiChatCompletionReasoning(payload: unknown): Pick<StreamResult, "reasoningContent" | "reasoningField"> {
  if (!payload || typeof payload !== "object") return {};
  const choices = (payload as { choices?: unknown }).choices;
  const choice = Array.isArray(choices) ? choices[0] as { message?: unknown } | undefined : undefined;
  const message = choice?.message && typeof choice.message === "object"
    ? choice.message as Record<string, unknown>
    : undefined;
  const reasoningContent = extractTextLike(message?.reasoning_content);
  if (reasoningContent) {
    return { reasoningContent, reasoningField: "reasoning_content" };
  }
  const reasoning = extractTextLike(message?.reasoning);
  return reasoning ? { reasoningContent: reasoning, reasoningField: "reasoning" } : {};
}

function buildGeminiRuntimeRequest(
  settings: StreamSettings,
  messages: ChatMessage[],
  maxTokens: number,
): { url: string; body: Record<string, unknown> } {
  const request = buildGeminiRequestForAuthMode(settings.baseUrl, {
    messages: messages as ProtocolChatMessage[],
    model: settings.model,
    maxTokens,
    stream: false,
  }, settings.authMode);
  return { url: request.url, body: request.body };
}

async function postJsonRequest(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  settings: StreamSettings,
  signal?: AbortSignal,
  callbacks?: Pick<StreamCallbacks, "onRequestDispatched" | "onUsageReceipt">,
): Promise<unknown> {
  if (signal?.aborted) throw createAbortError();
  const observePayload = (payload: unknown) => {
    const usage = callbacks?.onUsageReceipt && extractProviderTokenUsage(payload);
    if (usage) callbacks?.onUsageReceipt?.(usage);
    return payload;
  };

  if (settings.useRustProxy) {
    let result: string;
    const requestId = `proxy-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const cancelProxyRequest = () => {
      invoke("cancel_proxy_request", { requestId }).catch(() => {});
    };
    signal?.addEventListener("abort", cancelProxyRequest, { once: true });
    // Close the check/listener race: cancellation may occur after the initial
    // preflight but before the listener is installed. Rust remembers this
    // request-scoped early cancellation until the matching lease is acquired.
    if (signal?.aborted) {
      signal.removeEventListener("abort", cancelProxyRequest);
      throw createAbortError();
    }
    try {
      callbacks?.onRequestDispatched?.(body, url, requestId);
      result = await invoke<string>("proxy_request", {
        url,
        method: "POST",
        headers,
        body: JSON.stringify(body),
        authMode: settings.authMode,
        tokenRef: settings.tokenRef,
        requestId,
      });
    } catch (err) {
      if (signal?.aborted) throw createAbortError();
      throw toError(err, "Cloud request failed.");
    } finally {
      signal?.removeEventListener("abort", cancelProxyRequest);
    }
    if (signal?.aborted) throw createAbortError();
    const contentType = (result.match(/^__CONTENT_TYPE__:(.*)\n/) || [])[1]?.trim() || "";
    if (contentType.includes("text/event-stream")) {
      return observePayload(parseOpenAiResponsesSsePayload(result.replace(/^__CONTENT_TYPE__:.*\n/, "")));
    }
    return observePayload(JSON.parse(result));
  }

  callbacks?.onRequestDispatched?.(body, url);
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    let errorBody = "";
    try {
      errorBody = await response.text();
    } catch {
      // Ignore body-read failures and fall back to status text.
    }
    throw createProviderHttpError(response.status, response.statusText, errorBody, response.headers.get("retry-after"));
  }

  const responseContentType = response.headers.get("content-type") || "";
  if (responseContentType.includes("text/event-stream")) {
    return observePayload(parseOpenAiResponsesSsePayload(await response.text()));
  }
  return observePayload(await response.json());
}

async function requestOpenAiNonStreaming(
  messages: ChatMessage[],
  settings: StreamSettings,
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  maxTokensOverride?: number,
  tools?: ToolDefinition[],
  options: StreamRequestOptions = {},
): Promise<StreamResult> {
  const { onToken, onDone, onError } = callbacks;
  const streamStartedAt = Date.now();

  try {
    const maxTokens = maxTokensOverride ?? computeInitialMaxTokens(settings.contextLimit);
    const isGemini = isGeminiProvider(settings);
    const apiFormat = resolveEffectiveCloudApiFormat({
      protocol: settings.apiProtocol,
      apiFormat: settings.apiFormat,
      authMode: settings.authMode,
    });
    const geminiRequest = isGemini ? buildGeminiRuntimeRequest(settings, messages, maxTokens) : null;
    const apiUrl = geminiRequest?.url ?? buildApiUrl(settings);
    const headers = isGemini
      ? buildCloudHeaders("gemini", settings.apiKey, true, settings.customHeaders, settings.authMode)
      : buildCloudHeaders("openai", settings.apiKey, true, settings.customHeaders, settings.authMode);
    const minimalCompatibilityMode = isTranscriptCompatibilityRequest(messages);
    let payload: unknown;
    let acceptedRequestBody: Record<string, unknown> | null = null;
    let acceptedRequestProtocol = isGemini ? "gemini" : apiFormat === "responses"
      ? "openai_responses"
      : "openai_chat_completions";

    if (isGemini) {
      const requestBody = geminiRequest?.body ?? {};
      payload = await postJsonRequest(
        apiUrl,
        headers,
        requestBody,
        settings,
        signal,
        callbacks,
      );
      acceptedRequestBody = requestBody;
    } else if (apiFormat === "responses") {
      const callerOwnsContext = options.contextOwnership === "caller";
      const shouldIncludeTools = !minimalCompatibilityMode && shouldSendNativeTools(settings);
      const usesXmlToolProtocol =
        normalizeCloudToolProtocol(settings.toolProtocol) === "xml" ||
        isXmlProviderCompatibilityRequest(messages);
      const requestCandidates = buildOpenAiResponsesRequestCandidates({
        messages: messages as ProtocolChatMessage[],
        model: settings.model,
        tools,
        disableResponseStorage: settings.disableResponseStorage,
        reasoningEffort: settings.reasoningEffort,
        compact: !callerOwnsContext,
        includeTools: shouldIncludeTools,
        toolProtocol: usesXmlToolProtocol
          ? "xml"
          : shouldIncludeTools && (tools?.length || 0) > 0
          ? "native"
          : "none",
        targetInputTokens: settings.contextLimit
          ? computeContextBudgets(settings.contextLimit, maxTokens).inputBudget
          : undefined,
      });
      const responseTools = shouldIncludeTools && tools && tools.length > 0
        ? tools
        : [];
      let lastCompatibilityError: Error | null = null;
      let sawRetryableGatewayError = false;
      let gatewayCompactCandidates: ReturnType<typeof buildOpenAiResponsesRequestCandidates> | null = null;
      let gatewayCompactStructuredCandidate: (typeof requestCandidates)[number] | null = null;
      let gatewayCompactTranscriptCandidate: (typeof requestCandidates)[number] | null = null;
      let sawEmptyResponseCandidate = false;
      let lastEmptyResponseMode: string | null = null;

      for (let candidateIndex = 0; candidateIndex < requestCandidates.length; candidateIndex += 1) {
        const candidate = requestCandidates[candidateIndex];
        if (signal?.aborted) throw createAbortError();
        if (sawRetryableGatewayError && candidate.mode === "input_text_array") {
          continue;
        }
        try {
          const input = candidate.body.input;
          const instructions = candidate.body.instructions;
          const candidateTools = Array.isArray(candidate.body.tools) ? candidate.body.tools : [];
          emitStreamingConsole("streaming", "info", "OpenAI responses request", {
            url: apiUrl,
            model: settings.model,
            mode: candidate.mode,
            inputType: Array.isArray(input) ? "array" : typeof input,
            inputLen: Array.isArray(input) ? input.length : String(input ?? "").length,
            instructionsLen: typeof instructions === "string" ? instructions.length : 0,
            reasoningEffort: settings.reasoningEffort ?? "none",
            nativeTools: candidateTools.length,
          });
          const explicitOutputCap = Math.floor(Number(maxTokensOverride));
          const formattedBody = applyStreamResponseFormat({
            ...candidate.body,
            ...(options.omitMaxTokens !== true && Number.isFinite(explicitOutputCap) && explicitOutputCap > 0
              ? { max_output_tokens: explicitOutputCap } : {}),
          }, "openai_responses", options.responseFormat);
          const candidateBody = settings.authMode === "openai_chatgpt_oauth"
            ? ensureOpenAiChatGptCodexRequestBody(formattedBody)
            : formattedBody;
          const candidatePayload = await postJsonRequest(
            apiUrl,
            headers,
            candidateBody,
            settings,
            signal,
            callbacks,
          );
          const candidateTerminal = resolveOpenAiResponsesTerminalState(candidatePayload);
          if (candidateTerminal.status === "failed") {
            throw createOpenAiResponsesFailureError(candidatePayload);
          }
          if (candidateTerminal.status === "incomplete" || candidateTerminal.status === "in_progress") {
            payload = candidatePayload;
            acceptedRequestBody = candidateBody;
            emitStreamingConsole(
              "streaming",
              "warn",
              `OpenAI responses ended ${candidateTerminal.status}; preserving partial output as truncated`,
              candidateTerminal.incompleteReason || undefined,
            );
            break;
          }
          const candidateContent = extractOpenAiResponseText(candidatePayload, "responses");
          const candidateToolCalls = extractOpenAiResponsesToolCalls(candidatePayload);
          if (!candidateContent && candidateToolCalls.length === 0) {
            sawEmptyResponseCandidate = true;
            lastEmptyResponseMode = candidate.mode;
            emitStreamingConsole("streaming", "warn", `OpenAI responses empty output for ${candidate.mode}; trying next compatibility candidate`);
            lastCompatibilityError = new Error(`responses_empty_candidate:${candidate.mode}`);
            continue;
          }
          payload = candidatePayload;
          acceptedRequestBody = candidateBody;
          if (candidate.mode !== "message_text") {
            emitStreamingConsole("streaming", "info", `OpenAI responses fallback succeeded with ${candidate.mode}`);
          }
          break;
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          lastCompatibilityError = err instanceof Error ? err : new Error(errMsg);
          if (options.responseFormat && /response_format|text\.format|json_schema|schema/i.test(errMsg)) throw lastCompatibilityError;
          if (responseTools.length > 0 && candidate.mode !== "transcript_text" && isNativeToolCompatibilityErrorMessage(errMsg)) {
            throw lastCompatibilityError;
          }
          const failure = classifyProviderRequestFailure(err);
          const isRetryableGatewayError = failure?.kind === "transient" || isRetryableCloudErrorMessage(errMsg);
          if (isRetryableGatewayError) {
            if (callerOwnsContext || failure?.status === 429) throw lastCompatibilityError;
            if (gatewayCompactTranscriptCandidate && candidate === gatewayCompactTranscriptCandidate) {
              throw lastCompatibilityError;
            }
            sawRetryableGatewayError = true;
            if (!gatewayCompactCandidates) {
              gatewayCompactCandidates = buildOpenAiResponsesRequestCandidates({
                messages: messages as ProtocolChatMessage[],
                model: settings.model,
                tools,
                disableResponseStorage: settings.disableResponseStorage,
                reasoningEffort: "none",
                compact: true,
                compactionMode: "aggressive",
                includeTools: false,
                toolProtocol: usesXmlToolProtocol ? "xml" : "none",
                targetInputTokens: settings.contextLimit
                  ? Math.min(6000, computeContextBudgets(settings.contextLimit, maxTokens).inputBudget)
                  : 6000,
              });
              const compactStructuredCandidate = gatewayCompactCandidates.find((item) => item.mode === "message_text");
              const compactTranscriptCandidate = gatewayCompactCandidates.find((item) => item.mode === "transcript_text");
              gatewayCompactStructuredCandidate = compactStructuredCandidate || null;
              gatewayCompactTranscriptCandidate = compactTranscriptCandidate || null;
              requestCandidates.splice(
                candidateIndex + 1,
                0,
                ...[gatewayCompactStructuredCandidate, gatewayCompactTranscriptCandidate].filter(
                  (item): item is (typeof requestCandidates)[number] => !!item,
                ),
              );
              emitStreamingConsole(
                "streaming",
                "warn",
                `OpenAI responses retryable gateway failure with ${candidate.mode}; retrying with aggressive compact structured input before transcript fallback`,
                errMsg,
              );
            }
            continue;
          }
          if (!isProviderCompatibilityErrorMessage(errMsg)) {
            throw lastCompatibilityError;
          }
        }
        if (payload != null) break;
      }

      if (payload == null) {
        if (sawEmptyResponseCandidate) {
          const emptyModeSuffix = lastEmptyResponseMode ? ` mode=${lastEmptyResponseMode}` : "";
          throw new Error(
            `${PROVIDER_COMPATIBILITY_TAG} unsupported responses empty_body responses_empty_after_fallbacks${emptyModeSuffix}`,
          );
        }
        throw lastCompatibilityError ?? new Error("Responses request failed without a compatibility fallback result.");
      }
    } else {
      const nativeTools = !minimalCompatibilityMode && !!tools?.length && shouldSendNativeTools(settings);
      let chatBody: Record<string, unknown> = {
        model: settings.model,
        messages: mapOpenAiChatMessages(messages, settings, nativeTools, true, options.includeAssistantReasoningReplay !== false),
        stream: false,
        ...(nativeTools ? { tools: normalizeToolDefinitions(tools!) } : {}),
        ...(!minimalCompatibilityMode && options.omitMaxTokens !== true ? { max_tokens: maxTokens } : {}),
        ...(!minimalCompatibilityMode && settings.sendSamplingParameters === true && settings.temperature != null ? { temperature: settings.temperature } : {}),
        ...(!minimalCompatibilityMode && settings.sendSamplingParameters === true && settings.topP != null ? { top_p: settings.topP } : {}),
        ...(!minimalCompatibilityMode
          ? buildOpenAiCompatibleReasoningRequestExtras(
              settings,
              maxTokens,
              options.includeThinkingControl !== false,
            )
          : {}),
      };
      chatBody = applyStreamResponseFormat(chatBody, "openai_chat", options.responseFormat);
      applyOpenAiToolChoice(chatBody, settings, tools, options.toolChoice, minimalCompatibilityMode);
      payload = await postJsonRequest(
        apiUrl,
        headers,
        chatBody,
        settings,
        signal,
        callbacks,
      );
      acceptedRequestBody = chatBody;
    }

    const responsesTerminal = !isGemini && apiFormat === "responses"
      ? resolveOpenAiResponsesTerminalState(payload)
      : null;
    if (responsesTerminal?.status === "failed") {
      throw createOpenAiResponsesFailureError(payload);
    }
    const responsesIncomplete = responsesTerminal?.status === "incomplete" || responsesTerminal?.status === "in_progress";
    const content = isGemini ? extractGeminiResponseText(payload) : extractOpenAiResponseText(payload, apiFormat);
    const parsedToolCalls = isGemini
      ? []
      : apiFormat === "chat_completions"
      ? extractOpenAiChatCompletionToolCalls(payload)
      : extractOpenAiResponsesToolCalls(payload);
    // A function call inside an incomplete response may have truncated JSON
    // arguments. Keep it out of the executable tool channel until a completed
    // retry produces a terminal response.
    const toolCalls = responsesIncomplete ? [] : parsedToolCalls;
    const reasoning = !isGemini && apiFormat === "chat_completions"
      ? extractOpenAiChatCompletionReasoning(payload)
      : {};
    const providerAssistantReplay = isOpenAiCloudChatCompletions(settings) && settings.reasoningRequest !== "off"
      ? readOpenAiChatAssistantReplay(settings, payload)
      : undefined;
    const semanticProgress = analyzeSemanticStreamProgress({
      content,
      reasoningContent: reasoning.reasoningContent,
    });
    const completedAt = Date.now();
    const baseResult: StreamResult = {
      content,
      actionableContent: semanticProgress.actionableContent,
      semanticContent: semanticProgress.semanticContent,
      toolCalls,
      finishReason: responsesIncomplete
        ? "length"
        : toolCalls.length > 0
        ? "tool_calls"
        : apiFormat === "chat_completions"
          ? extractOpenAiChatCompletionFinishReason(payload)
          : "stop",
      ...reasoning,
      ...(providerAssistantReplay ? { providerAssistantReplay } : {}),
      ...(responsesTerminal && responsesTerminal.status !== "unknown"
        ? {
            responseStatus: responsesTerminal.status,
            ...(responsesTerminal.incompleteReason
              ? { responseIncompleteReason: responsesTerminal.incompleteReason }
              : {}),
          }
        : {}),
      streamDiagnostics: {
        rawContentChars: semanticProgress.rawContentChars,
        reasoningChars: semanticProgress.reasoningChars,
        semanticVisibleChars: semanticProgress.semanticVisibleChars,
        mirrorKind: semanticProgress.mirrorKind,
        overlapRatio: semanticProgress.overlapRatio,
        contentHash: semanticProgress.contentHash,
        reasoningHash: semanticProgress.reasoningHash,
        normalizedContentHash: semanticProgress.normalizedContentHash,
        normalizedReasoningHash: semanticProgress.normalizedReasoningHash,
        firstSemanticVisibleElapsedMs: semanticProgress.semanticVisibleChars > 0
          ? Math.max(0, completedAt - streamStartedAt)
          : null,
        firstToolElapsedMs: toolCalls.length > 0
          ? Math.max(0, completedAt - streamStartedAt)
          : null,
      },
      ...(extractProviderTokenUsage(payload) ? { usage: extractProviderTokenUsage(payload) } : {}),
    };
    const result = acceptedRequestBody
      ? attachVisualTransportReceipt(
          baseResult,
          messages,
          acceptedRequestBody,
          acceptedRequestProtocol,
          options.visualTransportBinding,
        )
      : baseResult;

    const displayContent = semanticProgress.mirrorKind === "none"
      ? content
      : semanticProgress.semanticContent;
    reportOutputCounts(callbacks, semanticProgress);
    if (displayContent) onToken(displayContent);
    onDone(result);
    return result;
  } catch (err) {
    const normalizedError = err instanceof Error ? err : toError(err, "LLM request failed.");
    onError(normalizedError);
    throw normalizedError;
  }
}

/**
 * Determine the API endpoint URL based on provider.
 * - Ollama: uses /api/chat (native format)
 * - Others: uses /v1/chat/completions (OpenAI-compatible)
 */
function buildApiUrl(settings: StreamSettings): string {
  const base = settings.baseUrl.replace(/\/+$/, "");

  if (isOllamaProvider(settings)) {
    // Ollama native API
    if (base.endsWith("/v1")) {
      return `${base.slice(0, -3)}/api/chat`;
    }
    if (base.includes("/api/chat")) return base;
    return `${base}/api/chat`;
  }

  return buildCloudMessagesApiUrl(
    base,
    isAnthropicProvider(settings) ? "anthropic" : isGeminiProvider(settings) ? "gemini" : "openai",
    resolveEffectiveCloudApiFormat({
      protocol: settings.apiProtocol,
      apiFormat: settings.apiFormat,
      authMode: settings.authMode,
    }),
  );
}

// ── Rust SSE Proxy (bypasses CORS for cloud endpoints) ────────────────
interface PreparedStreamingRequest {
  isOllama: boolean;
  isAnthropic: boolean;
  isGemini: boolean;
  maxTokens: number;
  body: Record<string, unknown>;
  apiUrl: string;
  headers: Record<string, string>;
  visualProtocol: "ollama" | "anthropic" | "gemini" | "openai_chat_completions";
  openAiReplay: ReturnType<typeof createOpenAiChatAssistantReplayCollector> | undefined;
}

function buildStreamingTransportRequest(
  messages: ChatMessage[],
  settings: StreamSettings,
  tools?: ToolDefinition[],
  maxTokensOverride?: number,
  options: StreamRequestOptions = {},
): PreparedStreamingRequest {
  const isOllama = isOllamaProvider(settings);
  const isAnthropic = isAnthropicProvider(settings);
  const isGemini = isGeminiProvider(settings);
  const isOpenAiCloud = isOpenAiCloudChatCompletions(settings);
  const openAiReplay = isOpenAiCloud && settings.reasoningRequest !== "off"
    ? createOpenAiChatAssistantReplayCollector(settings)
    : undefined;
  const maxTokens = maxTokensOverride ?? computeInitialMaxTokens(settings.contextLimit);
  const nativeTools = !!tools?.length && !isAnthropic && !isGemini && shouldSendNativeTools(settings);
  const geminiRequest = isGemini ? buildGeminiRuntimeRequest(settings, messages, maxTokens) : null;

  let body: Record<string, unknown> = isOllama
    ? {
        model: settings.model,
        messages: messages.map((m) => mapMessageForApi(m, true, {
          includeAssistantReasoning: settings.preserveAssistantReasoning === true,
        })),
        stream: true,
        options: buildOllamaOptions(settings, maxTokens),
        ...buildOllamaReasoningRequestExtras(settings, options.includeThinkingControl !== false),
      }
    : isAnthropic
      ? buildAnthropicRequestBody({
          messages: messages as ProtocolChatMessage[],
          model: settings.model,
          maxTokens,
          stream: true,
          tools,
          enablePromptCache: options.includeAnthropicPromptCache !== false,
        })
      : isGemini
        ? geminiRequest?.body ?? {}
        : {
            model: settings.model,
            messages: mapOpenAiChatMessages(
              messages,
              settings,
              nativeTools,
              false,
              options.includeAssistantReasoningReplay !== false,
            ),
            stream: true,
            ...(options.includeStreamUsage !== false ? { stream_options: { include_usage: true } } : {}),
            ...(isOmlxProvider(settings) && options.includePromptProgress !== false ? { return_progress: true } : {}),
            ...(options.omitMaxTokens !== true ? { max_tokens: maxTokens } : {}),
            ...(settings.sendSamplingParameters === true && settings.temperature != null ? { temperature: settings.temperature } : {}),
            ...(settings.sendSamplingParameters === true && settings.topP != null ? { top_p: settings.topP } : {}),
            ...buildOpenAiCompatibleReasoningRequestExtras(
              settings,
              maxTokens,
              options.includeThinkingControl !== false,
            ),
          };

  body = applyStreamResponseFormat(
    body,
    isOllama ? "ollama" : isAnthropic || isGemini ? "unsupported" : "openai_chat",
    options.responseFormat,
  );
  if (nativeTools) {
    body.tools = normalizeToolDefinitions(tools!);
  }
  applyOpenAiToolChoice(body, settings, tools, options.toolChoice);

  const visualProtocol: PreparedStreamingRequest["visualProtocol"] = isOllama
    ? "ollama"
    : isAnthropic
      ? "anthropic"
      : isGemini
        ? "gemini"
        : "openai_chat_completions";
  const apiUrl = geminiRequest?.url ?? buildApiUrl(settings);
  const protocol: CloudApiProtocol = isAnthropic ? "anthropic" : isGemini ? "gemini" : "openai";
  const headers: Record<string, string> = isOllama
    ? { "Content-Type": "application/json" }
    : buildCloudHeaders(protocol, settings.apiKey, true, settings.customHeaders, settings.authMode);

  return {
    isOllama,
    isAnthropic,
    isGemini,
    maxTokens,
    body,
    apiUrl,
    headers,
    visualProtocol,
    openAiReplay,
  };
}

async function executeGeminiNonStreaming(
  prepared: PreparedStreamingRequest,
  messages: ChatMessage[],
  settings: StreamSettings,
  callbacks: StreamCallbacks,
  signal: AbortSignal | undefined,
  options: StreamRequestOptions,
): Promise<StreamResult> {
  try {
    const payload = await postJsonRequest(prepared.apiUrl, prepared.headers, prepared.body, settings, signal, callbacks);
    const content = extractGeminiResponseText(payload);
    if (content) callbacks.onToken(content);
    const usage = extractProviderTokenUsage(payload);
    const result = attachVisualTransportReceipt({
      content,
      toolCalls: [],
      finishReason: "stop",
      ...(usage ? { usage } : {}),
    }, messages, prepared.body, prepared.visualProtocol, options.visualTransportBinding);
    callbacks.onDone(result);
    return result;
  } catch (err) {
    const normalizedError = err instanceof Error ? err : toError(err, "Gemini request failed.");
    callbacks.onError(normalizedError);
    throw normalizedError;
  }
}

type UnifiedStreamGuardAction =
  | { kind: "continue" }
  | { kind: "complete"; result: StreamResult; lifecycleStatus: "reasoning_guard" | "action_guard" }
  | {
      kind: "error";
      error: Error;
      tag: "_garbledAbort" | "_visibleTextRepetitionAbort" | "_toolCallRepetitionAbort" | "_semanticProgressAbort";
      lifecycleStatus?: "visible_text_repetition" | "tool_call_repetition" | "no_visible_progress_timeout";
      resetToken?: boolean;
    };

function createUnifiedStreamSession(params: {
  messages: ChatMessage[];
  settings: StreamSettings;
  callbacks: StreamCallbacks;
  options: StreamRequestOptions;
  prepared: PreparedStreamingRequest;
  streamStartedAt: number;
  streamId?: string;
  getStats: () => { chunkCount: number; byteCount: number };
  getOnModelOutput: () => (() => void) | undefined;
  isStopped: () => boolean;
  onReasoningTimeout: () => void;
}) {
  const {
    messages,
    settings,
    callbacks,
    options,
    prepared,
    streamStartedAt,
    streamId,
    getStats,
    getOnModelOutput,
    isStopped,
    onReasoningTimeout,
  } = params;
  const { onToken } = callbacks;
  const { body, visualProtocol, isAnthropic, openAiReplay } = prepared;

  let fullContent = "";
  let emittedOpenAiCompatibleText = "";
  let emittedOpenAiCompatibleReasoning = "";
  let providerReasoningContent = "";
  let providerReasoningField: StreamResult["reasoningField"] | null = null;
  let providerTokenUsage: StreamResult["usage"] | undefined;
  let semanticProgress = analyzeSemanticStreamProgress({ content: "", reasoningContent: "" });
  let lastPublicText = "";
  let firstSemanticVisibleAt: number | null = null;
  let firstToolAt: number | null = null;
  let emittedMirrorSemanticContent = "";
  let finishReason: "stop" | "length" | "tool_calls" | null = null;
  let providerTerminalSeen = false;
  let clientStopReason: StreamResult["clientStopReason"];
  let bufferedToolSilenceTimedOut = false;
  const toolCallsMap = new Map<number, StreamedToolCall>();
  const observeTool = createNativeToolRepetitionGuard();
  const repetition = options.reasoningRepetitionScope && createReasoningRepetitionGuard(options.reasoningRepetitionScope);

  let sseBuffer = "";
  let reasoningActive = false;
  let reasoningBuffer = "";
  let reasoningEmitted = false;
  let reasoningGarbled = false;

  const isGarbled = (s: string) => /^[?]+$/.test(s);
  const openReasoningBlock = () => {
    if (!reasoningActive) reasoningActive = true;
  };
  const closeReasoningBlock = () => {
    if (reasoningActive) reasoningActive = false;
  };

  const refreshSemanticProgress = () => {
    semanticProgress = analyzeSemanticStreamProgress({
      content: fullContent,
      reasoningContent: providerReasoningContent,
    });
    if (semanticProgress.semanticVisibleChars > 0 && firstSemanticVisibleAt === null) {
      firstSemanticVisibleAt = Date.now();
      if (callbacks.auditClock) callbacks.auditClock.timing.firstTextMs ??= Math.max(0, firstSemanticVisibleAt - callbacks.auditClock.start);
    }
    reportOutputCounts(callbacks, semanticProgress);
    if (callbacks.onPublicText && semanticProgress.semanticContent !== lastPublicText) {
      lastPublicText = semanticProgress.semanticContent;
      callbacks.onPublicText(lastPublicText);
    }
  };

  const anthropicProcessor = isAnthropic
    ? createAnthropicStreamProcessor(
        (token) => {
          fullContent += token;
          refreshSemanticProgress();
          onToken(token);
        },
        () => getOnModelOutput()?.(),
        callbacks.onUsageReceipt,
      )
    : null;

  const reasoningOnlyTimer = createReasoningOnlyTimer(
    options.reasoningOnlyTimeoutMs,
    (reason) => {
      if (reason === "buffered_tool_silence" && !isStopped() && !providerTerminalSeen) {
        bufferedToolSilenceTimedOut = true;
      }
      onReasoningTimeout();
    },
    {
      now: options.onReasoningOnlyElapsedMs && (() => performance.now()),
      onElapsedMs: options.onReasoningOnlyElapsedMs,
      resolveTimeoutMs: options.resolveReasoningOnlyTimeoutMs && (() => {
        const ms = options.resolveReasoningOnlyTimeoutMs!();
        if (callbacks.auditClock && ms && Number.isFinite(ms) && ms > 0) callbacks.auditClock.timing.reasoningBudgetMs = ms;
        return ms;
      }),
      // Match the native transport's default stream phase deadline. Decide from
      // the actual outgoing request, including tool-free compatibility retries.
      bufferedToolTimeoutMs: Array.isArray(body.tools) && body.tools.length
        ? options.bufferedToolTimeoutMs ?? (options.timeoutMs && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 600_000)
        : undefined,
      bufferedToolSilenceTimeoutMs: Array.isArray(body.tools) && body.tools.length
        ? options.bufferedToolSilenceTimeoutMs
        : undefined,
    },
  );

  const buildSemanticDiagnostics = (): StreamSemanticDiagnostics => ({
    rawContentChars: semanticProgress.rawContentChars,
    reasoningChars: semanticProgress.reasoningChars,
    semanticVisibleChars: semanticProgress.semanticVisibleChars,
    mirrorKind: semanticProgress.mirrorKind,
    overlapRatio: semanticProgress.overlapRatio,
    contentHash: semanticProgress.contentHash,
    reasoningHash: semanticProgress.reasoningHash,
    normalizedContentHash: semanticProgress.normalizedContentHash,
    normalizedReasoningHash: semanticProgress.normalizedReasoningHash,
    firstSemanticVisibleElapsedMs: firstSemanticVisibleAt === null
      ? null
      : Math.max(0, firstSemanticVisibleAt - streamStartedAt),
    firstToolElapsedMs: firstToolAt === null
      ? null
      : Math.max(0, firstToolAt - streamStartedAt),
    ...(bufferedToolSilenceTimedOut ? { bufferedToolSilenceTimeout: true } : {}),
  });

  const emitContentForDisplay = (rawDelta: string) => {
    if (!rawDelta) return;
    if (semanticProgress.mirrorKind === "none") {
      onToken(rawDelta);
      return;
    }
    const nextSemantic = semanticProgress.semanticContent;
    const semanticDelta = nextSemantic.startsWith(emittedMirrorSemanticContent)
      ? nextSemantic.slice(emittedMirrorSemanticContent.length)
      : emittedMirrorSemanticContent
        ? ""
        : nextSemantic;
    emittedMirrorSemanticContent = nextSemantic;
    if (semanticDelta) onToken(semanticDelta);
  };

  const buildCurrentOpenAiCompatibleResult = (): StreamResult => attachVisualTransportReceipt({
    content: fullContent,
    actionableContent: semanticProgress.actionableContent,
    semanticContent: semanticProgress.semanticContent,
    toolCalls: clientStopReason === "reasoning_only_timeout" ? [] : finalizeStreamedToolCalls(toolCallsMap),
    finishReason,
    ...(clientStopReason ? { clientStopReason } : {}),
    streamDiagnostics: buildSemanticDiagnostics(),
    ...(providerTokenUsage ? { usage: providerTokenUsage } : {}),
    ...openAiStreamReplayResult(openAiReplay, fullContent, providerReasoningContent, toolCallsMap, clientStopReason),
    ...(providerReasoningContent.trim()
      ? {
          reasoningContent: providerReasoningContent,
          ...(providerReasoningField ? { reasoningField: providerReasoningField } : {}),
        }
      : {}),
  }, messages, body, visualProtocol, options.visualTransportBinding);

  const buildResult = (): StreamResult => {
    const result = anthropicProcessor
      ? attachVisualTransportReceipt(
        {
          ...anthropicProcessor.getResult(),
          ...(clientStopReason ? { toolCalls: [], finishReason: null, clientStopReason } : {}),
        },
        messages,
        body,
        visualProtocol,
        options.visualTransportBinding,
      )
      : buildCurrentOpenAiCompatibleResult();
    repetition?.settle(result.reasoningContent ?? "");
    return result;
  };

  const triggerReasoningOnlyTimeout = (): StreamResult | null => {
    if (isStopped() || providerTerminalSeen) return null;
    clientStopReason = "reasoning_only_timeout";
    finishReason = null;
    closeReasoningBlock();
    reasoningBuffer = "";
    const result = buildResult();
    emitStreamingConsole(
      "streaming",
      "warn",
      "Reasoning-only stream reached its limit before visible output or a tool call.",
      { reason: "reasoning_only_timeout", reasoningChars: result.reasoningContent?.length || 0 },
    );
    return result;
  };

  const processSseLine = (line: string, checkGuards: boolean): UnifiedStreamGuardAction => {
    const trimmed = line.trim();
    if (!trimmed) return { kind: "continue" };
    if (trimmed === "data: [DONE]" || trimmed === "data:[DONE]") {
      providerTerminalSeen = true;
      reasoningOnlyTimer.clear();
      return { kind: "continue" };
    }
    const jsonText = trimmed.startsWith("data: ")
      ? trimmed.slice(6)
      : trimmed.startsWith("data:")
        ? trimmed.slice(5).trimStart()
        : trimmed;
    let json: unknown;
    try {
      json = JSON.parse(jsonText);
    } catch {
      return { kind: "continue" };
    }

    openAiReplay?.observe(json);
    const usage = extractProviderTokenUsage(json);
    if (usage) {
      providerTokenUsage = usage;
      callbacks.onUsageReceipt?.(usage);
    }
    if (checkGuards) {
      const promptProgress = extractStreamPromptProgress(json);
      if (promptProgress) {
        const { chunkCount, byteCount } = getStats();
        callbacks.onLifecycle?.({
          phase: "prompt_progress",
          ...(streamId ? { streamId } : {}),
          elapsedMs: Date.now() - streamStartedAt,
          chunkCount,
          byteCount,
          ...promptProgress,
        });
      }
    }

    const extracted = extractOpenAiCompatibleDelta(json);
    const resolvedReasoning = resolveOpenAiCompatibleReasoningDelta(extracted, emittedOpenAiCompatibleReasoning);
    emittedOpenAiCompatibleReasoning = resolvedReasoning.emittedText;
    const reasoningDelta = resolvedReasoning.delta;
    if (reasoningDelta && !reasoningGarbled) {
      const firstReasoning = !providerReasoningContent;
      providerReasoningContent += reasoningDelta;
      providerReasoningField = providerReasoningField ?? extracted.reasoningField;
      if (firstReasoning && callbacks.onLocalReasoningSource && isLocalProfile(settings)) {
        try { callbacks.onLocalReasoningSource(() => providerReasoningContent); }
        catch { /* Optional desktop rendering does not affect decoding. */ }
      }
      refreshSemanticProgress();
      if (checkGuards) {
        if (reasoningEmitted) {
          openReasoningBlock();
        } else {
          reasoningBuffer += reasoningDelta;
          if (!isGarbled(reasoningBuffer)) {
            reasoningEmitted = true;
            openReasoningBlock();
            reasoningBuffer = "";
          } else if (reasoningBuffer.length > 20) {
            reasoningGarbled = true;
            reasoningBuffer = "";
            emitStreamingConsole("streaming", "info", "reasoning_content is all '?' — cancelling stream");
            const garbledErr = new Error(
              "模型的思考令牌无法被服务器解码（reasoning_content 全为 '?'），无法产生回复。\n" +
              "建议：1) 更新 llama.cpp 至最新版本  2) 在服务端启动时加 --reasoning off  3) 更换模型",
            );
            return { kind: "error", error: garbledErr, tag: "_garbledAbort" };
          }
        }
      }
    }

    const resolvedText = resolveOpenAiCompatibleTextDelta(extracted, emittedOpenAiCompatibleText);
    emittedOpenAiCompatibleText = resolvedText.emittedText;
    const textDelta = resolvedText.delta;
    const hasModelProgress = !!reasoningDelta || !!textDelta || extracted.toolCalls.length > 0;
    if (textDelta) {
      closeReasoningBlock();
      fullContent += textDelta;
      refreshSemanticProgress();
      if (checkGuards && toolCallsMap.size === 0) {
        const match = detectVisibleTextRepetition(semanticProgress.semanticContent);
        if (match) {
          finishReason = "length";
          closeReasoningBlock();
          const error = createVisibleTextRepetitionError(match);
          emitStreamingConsole(
            "streaming",
            "warn",
            "Visible stream repetition detected; cancelling before further duplicate output.",
            {
              ...match,
              samplePreview: visibleRepetitionSamplePreview(semanticProgress.semanticContent, match.cycleChars),
            },
          );
          return {
            kind: "error",
            error,
            tag: "_visibleTextRepetitionAbort",
            lifecycleStatus: "visible_text_repetition",
            resetToken: true,
          };
        }
      }
      emitContentForDisplay(textDelta);
    }

    if (extracted.finishReason) finishReason = extracted.finishReason;
    if (extracted.providerTerminal) providerTerminalSeen = true;
    if (extracted.toolCalls.length > 0) {
      for (const tc of extracted.toolCalls as Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>) {
        const idx = tc.index ?? 0;
        const existing = toolCallsMap.get(idx);
        if (existing) {
          if (!existing.id && tc.id) existing.id = tc.id;
          if (!existing.name && tc.function?.name) existing.name = tc.function.name;
          if (tc.function?.arguments) existing.arguments += tc.function.arguments;
        } else {
          toolCallsMap.set(idx, {
            index: idx,
            id: tc.id ?? "",
            name: tc.function?.name ?? "",
            arguments: tc.function?.arguments ?? "",
          });
        }
        if (firstToolAt === null) {
          firstToolAt = Date.now();
          try { callbacks.onToolStarted?.(); } catch { /* Presentation only. */ }
          if (callbacks.auditClock) callbacks.auditClock.timing.firstToolMs ??= Math.max(0, firstToolAt - callbacks.auditClock.start);
        }
        const cycle = checkGuards && observeTool(toolCallsMap.get(idx)!, !existing);
        if (cycle) {
          // No prefix of this canceled batch is executable. Do not include
          // model arguments (possibly sensitive) in diagnostics or feedback.
          toolCallsMap.clear();
          closeReasoningBlock();
          const code = "STREAM_TOOL_CALL_REPETITION";
          const error = Object.assign(new Error(
            `${code}: a ${cycle.unitCount}-call cycle repeated ${cycle.repetitions} times without feedback.`,
          ), { code });
          return { kind: "error", error, tag: "_toolCallRepetitionAbort", lifecycleStatus: "tool_call_repetition", resetToken: true };
        }
      }
    }

    if (!checkGuards) return { kind: "continue" };

    if (hasModelProgress) {
      getOnModelOutput()?.();
      const { chunkCount, byteCount } = getStats();
      callbacks.onLifecycle?.({
        phase: "model_progress",
        ...(streamId ? { streamId } : {}),
        elapsedMs: Date.now() - streamStartedAt,
        chunkCount,
        byteCount,
        status: "streaming",
      });
    }

    if (!isStopped() && finishReason === null && shouldStopActionlessStream({
      reasoningChars: providerReasoningContent.length,
      visibleChars: semanticProgress.semanticVisibleChars,
      toolCallCount: toolCallsMap.size,
      actionOnlyCharLimit: options.actionOnlyCharLimit,
    })) {
      clientStopReason = "action_char_limit";
      closeReasoningBlock();
      reasoningBuffer = "";
      const dynamicLimit = Math.max(1, Math.floor(Number(options.actionOnlyCharLimit) || 1));
      emitStreamingConsole(
        "streaming",
        "warn",
        `Action-oriented stream exceeded ${dynamicLimit} chars without a tool call; cancelling stream.`,
      );
      return { kind: "complete", result: buildResult(), lifecycleStatus: "action_guard" };
    }

    if (!isStopped() && !providerTerminalSeen && finishReason === null && shouldStopReasoningOnlyStream({
      reasoningChars: providerReasoningContent.length,
      visibleChars: semanticProgress.semanticVisibleChars,
      toolCallCount: toolCallsMap.size,
      settings,
      reasoningOnlyCharLimit: options.reasoningOnlyCharLimit,
    })) {
      clientStopReason = "reasoning_char_limit";
      closeReasoningBlock();
      reasoningBuffer = "";
      const result = buildResult();
      emitStreamingConsole(
        "streaming",
        "warn",
        "Reasoning-only stream reached its limit before visible output or a tool call.",
        { reason: "reasoning_char_limit", reasoningChars: result.reasoningContent?.length || 0 },
      );
      return { kind: "complete", result, lifecycleStatus: "reasoning_guard" };
    }

    const elapsedMs = Date.now() - streamStartedAt;
    if (
      !isStopped() &&
      options.contextOwnership !== "caller" &&
      shouldStopNoVisibleStreamStall({
        elapsedMs,
        visibleChars: semanticProgress.semanticVisibleChars,
        toolCallCount: toolCallsMap.size,
        reasoningChars: providerReasoningContent.length,
      })
    ) {
      finishReason = "length";
      closeReasoningBlock();
      reasoningBuffer = "";
      const message = `STREAM_NO_VISIBLE_PROGRESS_TIMEOUT: model stream produced chunks for ${elapsedMs}ms without semantic-visible output or tool calls.`;
      const { chunkCount, byteCount } = getStats();
      emitStreamingConsole(
        "streaming",
        "warn",
        "Stream produced chunks but no visible content or tool calls; cancelling.",
        { elapsedMs, chunkCount, byteCount },
      );
      return {
        kind: "error",
        error: new Error(message),
        tag: "_semanticProgressAbort",
        lifecycleStatus: "no_visible_progress_timeout",
      };
    }

    return { kind: "continue" };
  };

  // Inspect after decoding the whole transport chunk. If a subsequent frame
  // is incomplete, give that frame a chance to supply an action first.
  let pendingMatch: ReasoningRepetition | undefined;
  const inspectReasoning = (): UnifiedStreamGuardAction => {
    if (!repetition || isStopped() || providerTerminalSeen || finishReason || clientStopReason ||
        toolCallsMap.size || fullContent.trim()) return { kind: "continue" };
    const progress = anthropicProcessor?.getProgress();
    if (progress && (progress.finished || progress.toolCalls[Symbol.iterator]().next().done === false)) {
      return { kind: "continue" };
    }
    const text = anthropicProcessor?.getResult().reasoningContent ?? providerReasoningContent;
    const match = pendingMatch ?? repetition.inspect(text);
    if (!match) return { kind: "continue" };
    if (!pendingMatch && sseBuffer.trim()) {
      pendingMatch = match;
      return { kind: "continue" };
    }
    clientStopReason = "reasoning_repetition";
    reasoningOnlyTimer.clear();
    closeReasoningBlock();
    repetition.settle(text);
    providerReasoningContent = emittedOpenAiCompatibleReasoning = reasoningBuffer = "";
    // A recovery attempt receives only the reason and counters. Never turn
    // the repeated private trace into assistant history or a log sample.
    const result = attachVisualTransportReceipt({
      content: "", toolCalls: [], finishReason: null, clientStopReason, reasoningRepetition: match,
      ...(providerTokenUsage ? { usage: providerTokenUsage } : {}),
      streamDiagnostics: {
        ...buildSemanticDiagnostics(), reasoningChars: text.length, reasoningHash: null, normalizedReasoningHash: null,
      },
    }, messages, body, visualProtocol, options.visualTransportBinding);
    return { kind: "complete", result, lifecycleStatus: "reasoning_guard" };
  };

  const processChunk = (rawChunk: string): UnifiedStreamGuardAction => {
    if (anthropicProcessor) {
      anthropicProcessor.processChunk(rawChunk);
      if (callbacks.auditClock && callbacks.auditClock.timing.firstToolMs == null &&
          !anthropicProcessor.getProgress().toolCalls[Symbol.iterator]().next().done) {
        callbacks.auditClock.timing.firstToolMs = Math.max(0, Date.now() - callbacks.auditClock.start);
      }
      if (options.reasoningOnlyTimeoutMs || options.resolveReasoningOnlyTimeoutMs) reasoningOnlyTimer.observe(anthropicProcessor.getProgress());
      return inspectReasoning();
    }
    sseBuffer += rawChunk;
    const lines = sseBuffer.split("\n");
    sseBuffer = lines.pop() ?? "";
    if (!lines.length) return { kind: "continue" };
    for (const line of lines) {
      const action = processSseLine(line, true);
      if (action.kind !== "continue") return action;
    }
    // A single transport chunk can end private decoding and start a buffered
    // write. Let the complete chunk establish progress before timing it out.
    reasoningOnlyTimer.observe({
      reasoningChars: providerReasoningContent.length,
      visibleChars: semanticProgress.semanticVisibleChars,
      toolCalls: toolCallsMap.values(),
      finished: providerTerminalSeen || isStopped(),
    });
    return inspectReasoning();
  };

  const flush = (checkGuards: boolean): UnifiedStreamGuardAction => {
    if (anthropicProcessor) {
      if (!clientStopReason) anthropicProcessor.flush();
      return { kind: "continue" };
    }
    if (!clientStopReason && sseBuffer.trim()) {
      const pending = sseBuffer;
      sseBuffer = "";
      for (const line of pending.split("\n")) {
        const action = processSseLine(line, checkGuards);
        if (action.kind !== "continue") return action;
      }
    }
    return { kind: "continue" };
  };

  const finalize = (): { ok: true; result: StreamResult } | { ok: false; error: Error } => {
    closeReasoningBlock();
    reasoningBuffer = "";
    if (reasoningGarbled && !fullContent.trim()) {
      return {
        ok: false,
        error: new Error(
          "模型只输出了无法解码的思考令牌（reasoning_content 全为 '?'），没有产生实际回复内容。\n" +
          "可能原因：llama.cpp 版本不支持该模型的 thinking 模式。\n" +
          "建议：更新 llama.cpp 至最新版本，或更换不启用 thinking 的模型。",
        ),
      };
    }
    reasoningGarbled = true;
    return { ok: true, result: buildResult() };
  };

  return {
    processChunk,
    flush,
    finalize,
    triggerReasoningOnlyTimeout,
    clearTimer: () => reasoningOnlyTimer.clear(),
    getClientStopReason: () => clientStopReason,
  };
}

// When useRustProxy is true, the POST request is made from Rust.
// Chunks arrive as Tauri events and are parsed using the same SSE logic.
type RustStreamChunkPayload = { stream_id: string; chunk: string };
type RustStreamDonePayload = {
  stream_id: string;
  status: string;
  error?: string;
  http_status?: number;
  retry_after?: string;
};

// Share one listener per global Tauri event name and dispatch by stream_id so
// finishing one concurrent stream never unregisters callbacks while sibling
// streams are still receiving chunks from Rust. Unlisten only when the last
// active stream completes so idle sessions keep zero dangling listeners.
const rustStreamChunkHandlers = new Map<string, (payload: RustStreamChunkPayload) => void>();
const rustStreamDoneHandlers = new Map<string, (payload: RustStreamDonePayload) => void>();
let rustStreamListenersReady: Promise<void> | null = null;
let rustStreamUnlisteners: { chunk: UnlistenFn; done: UnlistenFn } | null = null;

async function detachStreamListener(unlisten: UnlistenFn) {
  try { await unlisten(); } catch {
    // A closed Tauri window can reject cleanup. Release its sibling anyway.
  }
}

function ensureRustStreamListeners(): Promise<void> {
  if (!rustStreamListenersReady) {
    // Two registrations may settle in either order. A failed setup owns and
    // releases every successful registration, including one that resolved late.
    const ready = Promise.allSettled([
      Promise.resolve().then(() => listen<RustStreamChunkPayload>("chat-stream-chunk", (event) => {
        if (rustStreamListenersReady === ready) rustStreamChunkHandlers.get(event.payload.stream_id)?.(event.payload);
      })),
      Promise.resolve().then(() => listen<RustStreamDonePayload>("chat-stream-done", (event) => {
        if (rustStreamListenersReady === ready) rustStreamDoneHandlers.get(event.payload.stream_id)?.(event.payload);
      })),
    ]).then(async ([chunk, done]) => {
      if (chunk.status === "fulfilled" && done.status === "fulfilled" &&
          rustStreamListenersReady === ready && (rustStreamChunkHandlers.size || rustStreamDoneHandlers.size)) {
        rustStreamUnlisteners = { chunk: chunk.value, done: done.value };
        return;
      }
      if (rustStreamListenersReady === ready) {
        rustStreamListenersReady = null;
        rustStreamUnlisteners = null;
      }
      await Promise.all([chunk, done].map(result =>
        result.status === "fulfilled" && detachStreamListener(result.value)));
      if (chunk.status === "rejected") throw chunk.reason;
      if (done.status === "rejected") throw done.reason;
    });
    rustStreamListenersReady = ready;
  }
  return rustStreamListenersReady;
}

function releaseRustStreamHandlers(streamId: string): void {
  rustStreamChunkHandlers.delete(streamId);
  rustStreamDoneHandlers.delete(streamId);
  if (rustStreamChunkHandlers.size === 0 && rustStreamDoneHandlers.size === 0) {
    const unlisteners = rustStreamUnlisteners;
    rustStreamUnlisteners = null;
    rustStreamListenersReady = null;
    if (unlisteners) {
      void detachStreamListener(unlisteners.chunk);
      void detachStreamListener(unlisteners.done);
    }
  }
}

async function streamViaRustProxy(
  messages: ChatMessage[],
  settings: StreamSettings,
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  tools?: ToolDefinition[],
  maxTokensOverride?: number,
  options: StreamRequestOptions = {},
): Promise<StreamResult> {
  const { onToken, onDone, onError } = callbacks;
  const prepared = buildStreamingTransportRequest(messages, settings, tools, maxTokensOverride, options);
  if (prepared.isGemini) {
    return executeGeminiNonStreaming(prepared, messages, settings, callbacks, signal, options);
  }

  const streamId = `stream-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const streamStartedAt = Date.now();
  let rustProxyChunkCount = 0;
  let rustProxyByteCount = 0;
  let lastChunkAt = streamStartedAt;
  let lastProgressLifecycleAt = 0;
  let lastNoProgressWarningAt = 0;
  const STREAM_PROGRESS_LIFECYCLE_INTERVAL_MS = 5_000;
  const STREAM_NO_PROGRESS_WARNING_MS = 45_000;
  callbacks.onLifecycle?.({
    phase: "stream_started",
    streamId,
    elapsedMs: 0,
    chunkCount: 0,
    byteCount: 0,
    status: "started",
  });

  let resolveResult: ((result: StreamResult) => void) | null = null;
  let rejectResult: ((err: Error) => void) | null = null;
  const resultPromise = new Promise<StreamResult>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  let onModelOutput: (() => void) | undefined;
  let noProgressInterval: ReturnType<typeof setInterval> | null = null;
  let abortSignalHandler: (() => void) | null = null;
  let startStreamInvoked = false;
  let resolved = false;

  const cleanup = () => {
    session.clearTimer();
    releaseRustStreamHandlers(streamId);
    if (signal && abortSignalHandler) {
      signal.removeEventListener("abort", abortSignalHandler);
      abortSignalHandler = null;
    }
    if (noProgressInterval !== null) {
      clearInterval(noProgressInterval);
      noProgressInterval = null;
    }
  };

  const applyGuardAction = (action: UnifiedStreamGuardAction) => {
    if (action.kind === "continue" || resolved) return;
    resolved = true;
    invoke("cancel_chat_stream", { streamId }).catch(() => {});
    if (action.kind === "complete") {
      callbacks.onLifecycle?.({
        phase: "stream_cancelled",
        streamId,
        elapsedMs: Date.now() - streamStartedAt,
        chunkCount: rustProxyChunkCount,
        byteCount: rustProxyByteCount,
        status: action.lifecycleStatus,
      });
      onDone(action.result);
      resolveResult?.(action.result);
    } else {
      if (action.lifecycleStatus) {
        callbacks.onLifecycle?.({
          phase: "stream_error",
          streamId,
          elapsedMs: Date.now() - streamStartedAt,
          chunkCount: rustProxyChunkCount,
          byteCount: rustProxyByteCount,
          status: action.lifecycleStatus,
          error: action.error.message,
        });
      }
      if (action.resetToken) onToken("__ESCALATION_RESET__:");
      onError(action.error);
      rejectResult?.(action.error);
    }
    cleanup();
  };

  const session = createUnifiedStreamSession({
    messages,
    settings,
    callbacks,
    options,
    prepared,
    streamStartedAt,
    streamId,
    getStats: () => ({ chunkCount: rustProxyChunkCount, byteCount: rustProxyByteCount }),
    getOnModelOutput: () => onModelOutput,
    isStopped: () => resolved,
    onReasoningTimeout: () => {
      const result = session.triggerReasoningOnlyTimeout();
      if (!result) return;
      applyGuardAction({ kind: "complete", result, lifecycleStatus: "reasoning_guard" });
    },
  });

  // ── Await shared listeners BEFORE starting stream ───────────────
  rustStreamChunkHandlers.set(streamId, (payload) => {
    if (resolved) return;
    try {
      const now = Date.now();
      rustProxyChunkCount++;
      rustProxyByteCount += payload.chunk.length;
      lastChunkAt = now;
      if (rustProxyChunkCount === 1) {
        callbacks.onLifecycle?.({
          phase: "first_chunk",
          streamId,
          elapsedMs: now - streamStartedAt,
          chunkCount: rustProxyChunkCount,
          byteCount: rustProxyByteCount,
          status: "streaming",
        });
      } else if (now - lastProgressLifecycleAt >= STREAM_PROGRESS_LIFECYCLE_INTERVAL_MS) {
        lastProgressLifecycleAt = now;
        callbacks.onLifecycle?.({
          phase: "chunk_progress",
          streamId,
          elapsedMs: now - streamStartedAt,
          chunkCount: rustProxyChunkCount,
          byteCount: rustProxyByteCount,
          status: "streaming",
        });
      }
      applyGuardAction(session.processChunk(payload.chunk));
    } catch (err) {
      if (resolved) return;
      resolved = true;
      const error = toError(err, "Failed to parse streaming response.");
      callbacks.onLifecycle?.({
        phase: "stream_error",
        streamId,
        elapsedMs: Date.now() - streamStartedAt,
        chunkCount: rustProxyChunkCount,
        byteCount: rustProxyByteCount,
        status: "error",
        error: error.message,
      });
      onError(error);
      rejectResult?.(error);
      cleanup();
    }
  });
  rustStreamDoneHandlers.set(streamId, (payload) => {
    if (resolved) return;
    resolved = true;
    callbacks.onLifecycle?.({
      phase: payload.status === "cancelled"
        ? "stream_cancelled"
        : payload.status === "error"
          ? "stream_error"
          : "stream_done",
      streamId,
      elapsedMs: Date.now() - streamStartedAt,
      chunkCount: rustProxyChunkCount,
      byteCount: rustProxyByteCount,
      status: payload.status,
      error: payload.error,
    });

    try {
      session.flush(true);
    } catch (err) {
      const error = toError(err, "Failed to finalize streaming response.");
      onError(error);
      rejectResult?.(error);
      cleanup();
      return;
    }

    if (payload.status === "error") {
      const errorMessage = payload.error?.trim() || "The cloud stream ended with an error but did not include details.";
      if (shouldRetryRustStreamAsNonStreaming(settings, errorMessage)) {
        emitStreamingConsole("streaming", "warn", "Rust stream read failed; retrying once with non-streaming local request", errorMessage);
        cleanup();
        onToken("__ESCALATION_RESET__:");
        void (async () => {
          try {
            const fallbackResult = await requestOpenAiNonStreaming(
              messages,
              settings,
              callbacks,
              signal,
              prepared.maxTokens,
              tools,
              options,
            );
            resolveResult?.(fallbackResult);
          } catch (fallbackErr) {
            rejectResult?.(toError(fallbackErr, "Local non-streaming fallback failed."));
          }
        })();
        return;
      }
      const err = payload.http_status
        ? createProviderHttpError(payload.http_status, "", errorMessage, payload.retry_after)
        : new Error(errorMessage);
      onError(err);
      rejectResult?.(err);
    } else if (payload.status === "cancelled") {
      const err = new Error("Stream cancelled");
      err.name = "AbortError";
      onError(err);
      rejectResult?.(err);
    } else {
      const finalized = session.finalize();
      if (!finalized.ok) {
        onError(finalized.error);
        rejectResult?.(finalized.error);
      } else {
        onDone(finalized.result);
        resolveResult?.(finalized.result);
      }
    }

    cleanup();
  });
  try {
    await ensureRustStreamListeners();
  } catch (err) {
    cleanup();
    throw err;
  }

  if (signal) {
    abortSignalHandler = () => {
      if (resolved) return;
      resolved = true;
      if (startStreamInvoked) {
        invoke("cancel_chat_stream", { streamId }).catch(() => {});
      }
      callbacks.onLifecycle?.({
        phase: "stream_cancelled",
        streamId,
        elapsedMs: Date.now() - streamStartedAt,
        chunkCount: rustProxyChunkCount,
        byteCount: rustProxyByteCount,
        status: "cancelled",
      });
      const error = createAbortError();
      onError(error);
      rejectResult?.(error);
      cleanup();
    };
    signal.addEventListener("abort", abortSignalHandler, { once: true });
    if (signal.aborted) {
      abortSignalHandler();
      return resultPromise;
    }
  }

  noProgressInterval = setInterval(() => {
    if (resolved) return;
    const now = Date.now();
    if (now - lastChunkAt < STREAM_NO_PROGRESS_WARNING_MS) return;
    if (now - lastNoProgressWarningAt < STREAM_NO_PROGRESS_WARNING_MS) return;
    lastNoProgressWarningAt = now;
    callbacks.onLifecycle?.({
      phase: "no_chunk_progress_warning",
      streamId,
      elapsedMs: now - streamStartedAt,
      chunkCount: rustProxyChunkCount,
      byteCount: rustProxyByteCount,
      status: "waiting_for_chunk",
    });
  }, 5_000);
  (noProgressInterval as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();

  startStreamInvoked = true;
  onModelOutput = callbacks.onRequestDispatched?.(prepared.body, prepared.apiUrl, streamId);
  invoke("start_chat_stream", {
    streamId,
    url: prepared.apiUrl,
    headers: prepared.headers,
    body: JSON.stringify(prepared.body),
    authMode: settings.authMode,
    tokenRef: settings.tokenRef,
    timeoutMs: options.timeoutMs,
  }).catch((err) => {
    if (resolved) return;
    resolved = true;
    invoke("cancel_chat_stream", { streamId }).catch(() => {});
    const error = toError(err, "Failed to start the cloud stream.");
    onError(error);
    rejectResult?.(error);
    cleanup();
  });

  return resultPromise;
}

/** JSON mode support belongs to the adapter, not semantic routing. */
export function resolveJsonObjectOutputOptions(settings: StreamSettings): Pick<StreamRequestOptions, "responseFormat"> {
  return isAnthropicProvider(settings) || isGeminiProvider(settings) || omitsStructuredOutputResponseFormat(settings)
    ? {} : { responseFormat: { type: "json_object" } };
}

function requestSendsAssistantReasoningReplay(
  messages: ChatMessage[],
  settings: StreamSettings,
  tools: ToolDefinition[] | undefined,
): boolean {
  if (
    isOllamaProvider(settings) ||
    isAnthropicProvider(settings) ||
    isGeminiProvider(settings) ||
    isOpenAiResponsesApi(settings)
  ) {
    return false;
  }
  const minimalCompatibilityMode = isTranscriptCompatibilityRequest(messages);
  const nativeTools = !minimalCompatibilityMode && Boolean(tools?.length) && shouldSendNativeTools(settings);
  const wireMessages = mapOpenAiChatMessages(messages, settings, nativeTools, minimalCompatibilityMode, true);
  return wireMessages.some((msg) =>
    Object.prototype.hasOwnProperty.call(msg, "reasoning_content") ||
    Object.prototype.hasOwnProperty.call(msg, "reasoning"),
  );
}

function retryContextAudit(audit: ProviderContextAudit): ProviderContextAudit {
  return { ...audit, attempt: "transport_retry", disposition: "retry", compacted: false, laneWaitMs: undefined };
}

// ── Main streaming function ─────────────────────────────────────────
export async function streamChatCompletion(
  messages: ChatMessage[], settings: StreamSettings, callbacks: StreamCallbacks,
  signal?: AbortSignal, tools?: ToolDefinition[], maxTokensOverride?: number,
  options: StreamRequestOptions = {},
): Promise<StreamResult> {
  // Caller-owned context is measured and projected before dispatch. Project
  // adapter-owned messages before native normalization reshapes the history.
  if (
    options.contextOwnership !== "caller" && isOmlxProvider(settings) &&
    hasNonLeadingMainDynamicSystemMessage(messages) &&
    await ensureOmlxOutboundCacheCompatibility(settings, { signal })
  ) {
    messages = projectOmlxOutboundMessages(messages);
  }
  const requestAttempt = (attemptCallbacks: StreamCallbacks) => {
    return streamChatCompletionWithUsage(messages, settings, attemptCallbacks, signal, tools, maxTokensOverride, options);
  };
  const maxTok = maxTokensOverride ?? computeInitialMaxTokens(settings.contextLimit);
  const ollama = isOllamaProvider(settings);
  const anthropic = isAnthropicProvider(settings);
  const gemini = isGeminiProvider(settings);
  const openAiResponses = isOpenAiResponsesApi(settings);
  const transcriptCompat = isTranscriptCompatibilityRequest(messages);
  const needsResponseFormatGuard = !anthropic && !gemini && Boolean(options.responseFormat);
  const needsStreamUsageGuard = !ollama && !anthropic && !gemini && !openAiResponses && !transcriptCompat && options.includeStreamUsage !== false;
  const needsPromptProgressGuard = isOmlxProvider(settings) && !openAiResponses && !transcriptCompat && options.includePromptProgress !== false;
  const needsThinkingControlGuard = !anthropic && !gemini && !openAiResponses && !transcriptCompat && options.includeThinkingControl !== false && (
    ollama
      ? Object.keys(buildOllamaReasoningRequestExtras(settings, true)).length > 0
      : Object.keys(buildOpenAiCompatibleReasoningRequestExtras(settings, maxTok, true)).length > 0
  );
  const needsReasoningReplayGuard = options.includeAssistantReasoningReplay !== false &&
    requestSendsAssistantReasoningReplay(messages, settings, tools);
  const needsForcedToolChoiceGuard = !openAiResponses &&
    (options.toolChoice === "required" || typeof options.toolChoice === "object") &&
    shouldAttachOpenAiToolChoice(settings, tools, options.toolChoice, transcriptCompat);
  const needsAnthropicPromptCacheGuard = anthropic && options.includeAnthropicPromptCache !== false;
  const needsMaxTokensGuard = !ollama && !options.omitMaxTokens && maxTok > 4_096;
  if (
    !needsMaxTokensGuard &&
    ((!needsResponseFormatGuard && !needsStreamUsageGuard && !needsPromptProgressGuard &&
      !needsThinkingControlGuard && !needsReasoningReplayGuard && !needsForcedToolChoiceGuard &&
      !needsAnthropicPromptCacheGuard) ||
      gemini)
  ) {
    return requestAttempt(callbacks);
  }
  let outputStarted = false;
  const terminalLifecycle: Parameters<NonNullable<StreamCallbacks["onLifecycle"]>>[0][] = [];
  const guarded: StreamCallbacks = {
    ...callbacks,
    onToken(token) { if (token) outputStarted = true; callbacks.onToken(token); },
    onDone() {},
    onError() {},
    onLifecycle(event) {
      if (["first_chunk", "chunk_progress", "model_progress"].includes(event.phase)) outputStarted = true;
      if (["stream_error", "stream_done", "stream_cancelled"].includes(event.phase)) terminalLifecycle.push(event);
      else callbacks.onLifecycle?.(event);
    },
  };
  let result: StreamResult;
  try {
    result = await requestAttempt(guarded);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const requestFailure = classifyProviderRequestFailure(error);
    const retryCallbacks = callbacks.contextAudit
      ? { ...callbacks, contextAudit: retryContextAudit(callbacks.contextAudit) } : callbacks;
    const canDowngradePreOutput = !signal?.aborted && !outputStarted && requestFailure?.kind !== "transient" &&
      (requestFailure?.status === undefined || requestFailure.status === 400 || requestFailure.status === 422);
    if (canDowngradePreOutput && needsMaxTokensGuard) {
      const clampedMaxTokens = parseProviderMaxTokensExceededLimit(errorMessage, maxTok);
      if (clampedMaxTokens !== null && clampedMaxTokens < maxTok) {
        emitStreamingConsole("streaming", "info", `max_tokens ${maxTok} exceeded provider limit; retrying with ${clampedMaxTokens}`);
        callbacks.onLifecycle?.({ phase: "optional_field_downgraded", status: "max_tokens_clamped" });
        return streamChatCompletion(messages, settings, retryCallbacks, signal, tools, clampedMaxTokens, options);
      }
    }
    if (canDowngradePreOutput && options.responseFormat && isUnsupportedStreamResponseFormat(errorMessage)) {
      emitStreamingConsole("streaming", "info", "optional response format unsupported; retrying the same request without that field");
      callbacks.onLifecycle?.({ phase: "response_format_downgraded", status: "unsupported_response_format" });
      const { responseFormat: _format, ...remaining } = options;
      return streamChatCompletion(messages, settings, retryCallbacks, signal, tools, maxTokensOverride, remaining);
    }
    if (canDowngradePreOutput && needsStreamUsageGuard && isUnsupportedStreamUsageOption(errorMessage)) {
      emitStreamingConsole("streaming", "info", "stream_options.include_usage unsupported; retrying the same request without that field");
      callbacks.onLifecycle?.({ phase: "optional_field_downgraded", status: "stream_usage" });
      return streamChatCompletion(messages, settings, retryCallbacks, signal, tools, maxTokensOverride, { ...options, includeStreamUsage: false });
    }
    if (canDowngradePreOutput && needsPromptProgressGuard && isUnsupportedPromptProgressOption(errorMessage)) {
      emitStreamingConsole("streaming", "info", "return_progress unsupported; retrying the same request without that field");
      callbacks.onLifecycle?.({ phase: "optional_field_downgraded", status: "prompt_progress" });
      return streamChatCompletion(messages, settings, retryCallbacks, signal, tools, maxTokensOverride, { ...options, includePromptProgress: false });
    }
    if (canDowngradePreOutput && needsThinkingControlGuard && isUnsupportedThinkingOption(errorMessage)) {
      emitStreamingConsole("streaming", "info", "thinking option unsupported; retrying the same request without that field");
      callbacks.onLifecycle?.({ phase: "optional_field_downgraded", status: "thinking_control" });
      return streamChatCompletion(messages, settings, retryCallbacks, signal, tools, maxTokensOverride, { ...options, includeThinkingControl: false });
    }
    if (canDowngradePreOutput && needsReasoningReplayGuard && isUnsupportedAssistantReasoningOption(errorMessage)) {
      emitStreamingConsole("streaming", "info", "assistant reasoning replay unsupported; retrying the same request without reasoning_content");
      callbacks.onLifecycle?.({ phase: "optional_field_downgraded", status: "assistant_reasoning_replay" });
      return streamChatCompletion(messages, settings, retryCallbacks, signal, tools, maxTokensOverride, { ...options, includeAssistantReasoningReplay: false });
    }
    if (canDowngradePreOutput && needsForcedToolChoiceGuard && /^http\s+(?:400|422)\b/i.test(errorMessage.trim()) && isRequiredToolChoiceCompatibilityErrorMessage(errorMessage)) {
      emitStreamingConsole("streaming", "info", "forced tool_choice unsupported; retrying the same request with tool_choice=auto");
      callbacks.onLifecycle?.({ phase: "optional_field_downgraded", status: "forced_tool_choice" });
      return streamChatCompletion(messages, settings, retryCallbacks, signal, tools, maxTokensOverride, { ...options, toolChoice: "auto" });
    }
    if (canDowngradePreOutput && needsAnthropicPromptCacheGuard && isUnsupportedAnthropicPromptCacheOption(errorMessage)) {
      emitStreamingConsole("streaming", "info", "Anthropic cache_control unsupported; retrying the same request without explicit cache breakpoints");
      callbacks.onLifecycle?.({ phase: "optional_field_downgraded", status: "anthropic_prompt_cache" });
      return streamChatCompletion(messages, settings, retryCallbacks, signal, tools, maxTokensOverride, { ...options, includeAnthropicPromptCache: false });
    }
    terminalLifecycle.forEach((event) => callbacks.onLifecycle?.(event));
    callbacks.onError(error instanceof Error ? error : toError(error, "Structured output request failed."));
    throw error;
  }
  terminalLifecycle.forEach((event) => callbacks.onLifecycle?.(event));
  callbacks.onDone(result);
  return result;
}

async function streamChatCompletionWithUsage(
  messages: ChatMessage[], settings: StreamSettings, callbacks: StreamCallbacks,
  signal: AbortSignal | undefined, tools: ToolDefinition[] | undefined, maxTokensOverride: number | undefined,
  options: StreamRequestOptions,
): Promise<StreamResult> {
  const owner = options.usageOwner;
  const audit = callbacks.contextAudit;
  if (!owner && !audit) return streamChatCompletionAttempt(messages, settings, callbacks, signal, tools, maxTokensOverride, options);

  let settleAttempt: ((usage?: ProviderTokenUsage) => void) | undefined;
  let settleAudit: ReturnType<typeof beginProviderContextAudit> | undefined;
  let reportedUsage: ProviderTokenUsage | undefined;
  let finalResult: StreamResult | undefined;
  const clock = audit ? { start: 0, timing: {} as ProviderDispatchTiming } : undefined;
  let dispatched = false;
  const finishAttempt = (result?: StreamResult, retry = false) => {
    settleAttempt?.(reportedUsage);
    try {
      if (!settleAudit || !clock) return;
      const timing = clock.timing;
      timing.outcome = retry ? "retry" : signal?.aborted ? "aborted" :
        result?.clientStopReason ? "client_stop" : result ? "returned" : "failed";
      if (result?.clientStopReason) timing.stopReason = result.clientStopReason;
      const diagnostics = result?.streamDiagnostics;
      if (diagnostics?.firstToolElapsedMs != null) timing.firstToolMs ??= diagnostics.firstToolElapsedMs;
      if (diagnostics?.firstSemanticVisibleElapsedMs != null) timing.firstTextMs ??= diagnostics.firstSemanticVisibleElapsedMs;
      settleAudit(reportedUsage, result, timing);
    }
    catch { /* Diagnostics cannot affect a provider request. */ }
  };
  const tracked: StreamCallbacks = {
    ...callbacks,
    auditClock: clock,
    onToken(token) {
      if (clock && token) clock.timing.firstModelMs ??= Math.max(0, Date.now() - clock.start);
      callbacks.onToken(token);
    },
    onLifecycle(event) {
      if (clock && event.phase === "first_chunk") clock.timing.firstChunkMs ??= Math.max(0, Date.now() - clock.start);
      if (clock && event.phase === "model_progress") clock.timing.firstModelMs ??= Math.max(0, Date.now() - clock.start);
      callbacks.onLifecycle?.(event);
    },
    onRequestDispatched(body, url, streamId) {
      finishAttempt(undefined, true);
      reportedUsage = undefined;
      settleAttempt = owner ? beginProviderUsageAttempt(owner) : undefined;
      settleAudit = undefined;
      try {
        if (audit && clock) {
          clock.start = Date.now();
          clock.timing = {
            requestTimeoutMs: options.timeoutMs, reasoningBudgetMs: options.reasoningOnlyTimeoutMs,
          };
          const protocol: ProviderContextAuditProtocol = isOllamaProvider(settings) ? "ollama" :
            isGeminiProvider(settings) ? "gemini" : isAnthropicProvider(settings) ? "anthropic" :
              "input" in body ? "openai_responses" : "openai_chat";
          const current = dispatched ? retryContextAudit(audit) : audit;
          dispatched = true;
          settleAudit = beginProviderContextAudit(current, body, settings.model, url, protocol, streamId, clock.start);
        }
      }
      catch { /* Diagnostics cannot affect a provider request. */ }
      const onOutput = callbacks.onRequestDispatched?.(body, url, streamId) ?? (() => {});
      if (!clock) return onOutput;
      const { timing, start } = clock;
      return () => {
        timing.firstModelMs ??= Math.max(0, Date.now() - start);
        onOutput();
      };
    },
    onUsageReceipt(usage) { reportedUsage = usage; },
  };
  try {
    finalResult = await streamChatCompletionAttempt(messages, settings, tracked, signal, tools, maxTokensOverride, options);
    reportedUsage ??= finalResult.usage;
    return finalResult;
  } finally {
    finishAttempt(finalResult);
  }
}

async function streamChatCompletionAttempt(
  messages: ChatMessage[],
  settings: StreamSettings,
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  tools?: ToolDefinition[],
  maxTokensOverride?: number,
  options: StreamRequestOptions = {},
): Promise<StreamResult> {
  const isOllama = isOllamaProvider(settings);
  const isAnthropic = isAnthropicProvider(settings);
  const shouldUseNonStreamingOpenAi =
    !isOllama
    && !isAnthropic
    && (isGeminiProvider(settings) || isOpenAiResponsesApi(settings) || isTranscriptCompatibilityRequest(messages));

  if (shouldUseNonStreamingOpenAi) {
    return requestOpenAiNonStreaming(messages, settings, callbacks, signal, maxTokensOverride, tools, options);
  }

  // Route through Rust proxy for cloud endpoints (bypasses CORS)
  if (settings.useRustProxy) {
    emitStreamingConsole("streaming", "info", "routing through Rust proxy", {
      url: settings.baseUrl,
      model: settings.model,
    });
    return streamViaRustProxy(messages, settings, callbacks, signal, tools, maxTokensOverride, options);
  }

  const { onToken, onDone, onError } = callbacks;
  const streamStartedAt = Date.now();
  let frontendChunkCount = 0;
  let frontendByteCount = 0;
  let frontendLastProgressLifecycleAt = 0;
  callbacks.onLifecycle?.({
    phase: "stream_started",
    elapsedMs: 0,
    chunkCount: 0,
    byteCount: 0,
    status: "started",
  });

  const prepared = buildStreamingTransportRequest(messages, settings, tools, maxTokensOverride, options);
  if (prepared.isGemini) {
    return executeGeminiNonStreaming(prepared, messages, settings, callbacks, signal, options);
  }

  let response: Response;
  let onModelOutput: (() => void) | undefined;
  try {
    onModelOutput = callbacks.onRequestDispatched?.(prepared.body, prepared.apiUrl);
    response = await fetch(prepared.apiUrl, {
      method: "POST",
      headers: prepared.headers,
      body: JSON.stringify(prepared.body),
      signal,
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") {
      onError(toError(err, "Aborted"));
      throw err;
    }
    if (isLocalProfile(settings) && isRecoverableFrontendTransportError(err)) {
      const normalizedError = toError(err, "Request failed.");
      emitStreamingConsole("streaming", "warn", "frontend stream transport failed; retrying through Rust proxy", {
        url: prepared.apiUrl,
        model: settings.model,
        error: normalizedError.message,
      });
      callbacks.onLifecycle?.({
        phase: "stream_error",
        status: "frontend_transport_retry_rust_proxy",
        error: normalizedError.message,
      });
      return streamViaRustProxy(
        messages,
        { ...settings, useRustProxy: true },
        callbacks,
        signal,
        tools,
        maxTokensOverride,
        options,
      );
    }
    const normalizedError = toError(err, "Request failed.");
    onError(normalizedError);
    throw normalizedError;
  }

  if (!response.ok || !response.body) {
    let errorBody = "";
    try {
      errorBody = await response.text();
    } catch { /* ignore */ }

    // Preserve status and Retry-After even when the body mentions a token limit.
    const httpErr = createProviderHttpError(response.status, response.statusText, errorBody, response.headers.get("retry-after"));
    onError(httpErr);
    throw httpErr;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let stopped = false;

  const session = createUnifiedStreamSession({
    messages,
    settings,
    callbacks,
    options,
    prepared,
    streamStartedAt,
    getStats: () => ({ chunkCount: frontendChunkCount, byteCount: frontendByteCount }),
    getOnModelOutput: () => onModelOutput,
    isStopped: () => stopped || Boolean(signal?.aborted),
    onReasoningTimeout: () => {
      if (signal?.aborted) return;
      const timedOut = session.triggerReasoningOnlyTimeout();
      if (!timedOut) return;
      stopped = true;
      callbacks.onLifecycle?.({
        phase: "stream_cancelled",
        elapsedMs: Date.now() - streamStartedAt,
        chunkCount: frontendChunkCount,
        byteCount: frontendByteCount,
        status: "reasoning_guard",
      });
      void reader.cancel().catch(() => {});
    },
  });

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || session.getClientStopReason() === "reasoning_only_timeout") break;
      const now = Date.now();
      frontendChunkCount += 1;
      frontendByteCount += value.byteLength;
      if (frontendChunkCount === 1) {
        callbacks.onLifecycle?.({
          phase: "first_chunk",
          elapsedMs: now - streamStartedAt,
          chunkCount: frontendChunkCount,
          byteCount: frontendByteCount,
          status: "streaming",
        });
      } else if (now - frontendLastProgressLifecycleAt >= 5_000) {
        frontendLastProgressLifecycleAt = now;
        callbacks.onLifecycle?.({
          phase: "chunk_progress",
          elapsedMs: now - streamStartedAt,
          chunkCount: frontendChunkCount,
          byteCount: frontendByteCount,
          status: "streaming",
        });
      }
      const chunkText = decoder.decode(value, { stream: true });
      const action = session.processChunk(chunkText);
      if (action.kind === "complete") {
        stopped = true;
        await reader.cancel().catch(() => {});
        onDone(action.result);
        return action.result;
      }
      if (action.kind === "error") {
        stopped = true;
        if (action.resetToken) onToken("__ESCALATION_RESET__:");
        await reader.cancel().catch(() => {});
        throw Object.assign(action.error, { [action.tag]: true });
      }
    }
  } catch (err) {
    if (
      (err as Error).name !== "AbortError" &&
      isLocalProfile(settings) &&
      isRecoverableFrontendTransportError(err)
    ) {
      const normalizedError = toError(err, "Streaming request failed.");
      emitStreamingConsole("streaming", "warn", "frontend response body ended early; retrying once through Rust proxy", {
        url: prepared.apiUrl,
        model: settings.model,
        error: normalizedError.message,
      });
      callbacks.onLifecycle?.({
        phase: "stream_error",
        status: "frontend_body_retry_rust_proxy",
        error: normalizedError.message,
      });
      await reader.cancel().catch(() => {});
      onToken("__ESCALATION_RESET__:");
      return streamViaRustProxy(
        messages,
        { ...settings, useRustProxy: true },
        callbacks,
        signal,
        tools,
        maxTokensOverride,
        options,
      );
    }
    if ((err as Error).name !== "AbortError") onError(toError(err, "Streaming request failed."));
    throw err;
  } finally {
    session.clearTimer();
  }

  session.flush(false);
  const finalized = session.finalize();
  if (!finalized.ok) {
    throw finalized.error;
  }

  if (finalized.result.finishReason === "length") {
    emitStreamingConsole("streaming", "warn", `Response truncated — finish_reason is "length". Consider increasing max_tokens.`);
  }

  onDone(finalized.result);
  return finalized.result;
}
