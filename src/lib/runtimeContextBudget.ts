import {
  RUNTIME_CONTEXT_BUDGET_EXCEEDED,
  RUNTIME_MEMORY_BUDGET_INSUFFICIENT,
  RuntimeContextBudgetExceededError,
  RuntimeMemoryBudgetInsufficientError,
  isRuntimeContextBudgetExceededError,
  isRuntimeMemoryBudgetInsufficientError,
} from "./runtimeContextBudgetError";
export {
  RUNTIME_CONTEXT_BUDGET_EXCEEDED,
  RUNTIME_MEMORY_BUDGET_INSUFFICIENT,
  RuntimeContextBudgetExceededError,
  RuntimeMemoryBudgetInsufficientError,
  isRuntimeContextBudgetExceededError,
  isRuntimeMemoryBudgetInsufficientError,
};

import { invoke } from "@tauri-apps/api/core";
import type { AgentMessage } from "./agentMessages";
import {
  compactContextForExecuteRecovery,
  computeContextBudgets,
  estimateMessagesTokens,
  type TrimMessage,
} from "./contextTrim";
import {
  getSystemMemory,
  type SystemMemoryInfo,
} from "./ipc";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const MIN_CONTEXT_TOKENS = 4_096;
const LOW_MEMORY_CONSTRAINED_CONTEXT_TOKENS = 8_192;
const MAX_DISCOVERED_CONTEXT_TOKENS = 1_048_576;
const CONTEXT_TOKEN_QUANTUM = 4_096;

/**
 * Shared local KV estimate already used by MAIN's Context settings. It is a
 * capacity estimate, never model capability: provider metadata remains the
 * hard upper bound.
 */
const ESTIMATED_KV_MIB_PER_1K_TOKENS = 130;
const MIN_MEMORY_RESERVE_BYTES = GIB;
const MEMORY_RESERVE_RATIO = 0.1;

export interface RuntimeContextBudget {
  readonly contextLimit: number;
  readonly outputBudget: number;
  readonly inputBudget: number;
  readonly readWindowChars: number;
  readonly source:
    | "configured"
    | "memory"
    | "provider_and_memory";
  readonly capabilityContextLimit?: number;
  readonly providerContextLimit: number | null;
  readonly providerOutputLimit: number | null;
  readonly preserveAssistantReasoning: boolean | null;
  readonly availableMemoryBytes: number | null;
  readonly totalMemoryBytes?: number | null;
  readonly memoryPressureLevel?: SystemMemoryInfo["pressure_level"] | null;
}

export interface OpenAiLocalModelCapability {
  readonly providerContextLimit: number | null;
  readonly providerOutputLimit: number | null;
  readonly loaded: boolean | null;
  readonly preserveAssistantReasoning: boolean | null;
  readonly configModelType?: string | null;
}

export interface OmlxModelReasoningCapability {
  readonly configModelType: string | null;
  readonly thinkingDefault: boolean | null;
  readonly reasoningLevels: readonly string[];
  readonly reasoningEfforts: readonly string[];
}

export interface RuntimeContextConfigLike {
  readonly activeProfile?: string;
  readonly local?: {
    readonly provider?: string;
    readonly endpoint?: string;
    readonly model?: string;
    readonly apiKey?: string;
    readonly contextLimit?: number;
  };
}

export interface RuntimeContextBudgetDependencies {
  readonly getSystemMemory?: () => Promise<SystemMemoryInfo>;
  readonly requestJson?: (
    url: string,
    headers: Record<string, string>,
  ) => Promise<unknown>;
}

function finitePositiveInteger(value: unknown): number | null {
  const number = Number(value);
  if (!Number.isFinite(number) || number < MIN_CONTEXT_TOKENS) return null;
  return Math.min(
    MAX_DISCOVERED_CONTEXT_TOKENS,
    Math.floor(number),
  );
}

function modelId(value: unknown): string {
  return String(value || "").trim();
}

function contextLimitFromModelRecord(
  value: unknown,
): number | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const field of [
    "max_model_len",
    "max_context_length",
    "context_length",
    "context_window",
    "contextLength",
    "kv_cache_limit",
    "effective_context_length",
  ]) {
    const limit = finitePositiveInteger(record[field]);
    if (limit !== null) return limit;
  }
  return null;
}

function outputLimitFromModelRecord(
  value: unknown,
): number | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const field of [
    "max_output_tokens",
    "max_completion_tokens",
    "maxOutputTokens",
  ]) {
    const number = Number(record[field]);
    if (Number.isFinite(number) && number > 0) {
      return Math.min(
        MAX_DISCOVERED_CONTEXT_TOKENS,
        Math.floor(number),
      );
    }
  }
  return null;
}

export function parseOpenAiLocalModelCapability(input: {
  readonly model: string;
  readonly modelsPayload: unknown;
  readonly statusPayload?: unknown;
}): OpenAiLocalModelCapability {
  const expectedModel = modelId(input.model);
  const modelRecords =
    input.modelsPayload &&
      typeof input.modelsPayload === "object" &&
      Array.isArray((input.modelsPayload as { data?: unknown }).data)
      ? (input.modelsPayload as { data: unknown[] }).data
      : [];
  const modelRecord = modelRecords.find((candidate) =>
    candidate &&
    typeof candidate === "object" &&
    modelId((candidate as Record<string, unknown>).id) === expectedModel
  );

  const statusRecords =
    input.statusPayload &&
      typeof input.statusPayload === "object" &&
      Array.isArray((input.statusPayload as { models?: unknown }).models)
      ? (input.statusPayload as { models: unknown[] }).models
      : [];
  const statusRecord = statusRecords.find((candidate) =>
    candidate &&
    typeof candidate === "object" &&
    modelId((candidate as Record<string, unknown>).id) === expectedModel
  ) as Record<string, unknown> | undefined;
  const loaded = statusRecord
    ? statusRecord.loaded === true && statusRecord.is_loading !== true
    : null;
  const preserveAssistantReasoning =
    typeof statusRecord?.preserve_thinking_default === "boolean"
      ? statusRecord.preserve_thinking_default
      : typeof statusRecord?.preserve_reasoning === "boolean"
        ? statusRecord.preserve_reasoning
        : null;

  const modelLimit = contextLimitFromModelRecord(modelRecord);
  const statusLimit = contextLimitFromModelRecord(statusRecord);
  const providerContextLimit = modelLimit !== null && statusLimit !== null
    ? Math.min(modelLimit, statusLimit)
    : modelLimit ?? statusLimit;
  const configModelType = typeof statusRecord?.config_model_type === "string" && statusRecord.config_model_type.trim()
    ? statusRecord.config_model_type.trim()
    : null;
  return {
    providerContextLimit,
    providerOutputLimit:
      outputLimitFromModelRecord(statusRecord) ||
      outputLimitFromModelRecord(modelRecord),
    loaded,
    preserveAssistantReasoning,
    ...(configModelType ? { configModelType } : {}),
  };
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const normalized = item.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

export function parseOmlxModelReasoningCapabilities(
  statusPayload: unknown,
): Record<string, OmlxModelReasoningCapability> {
  const root =
    statusPayload && typeof statusPayload === "object" && !Array.isArray(statusPayload)
      ? statusPayload as { models?: unknown; data?: unknown }
      : null;
  const records = Array.isArray(root?.models)
    ? root.models
    : Array.isArray(root?.data)
      ? root.data
      : [];
  const capabilities: Record<string, OmlxModelReasoningCapability> = {};
  for (const entry of records) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const id = modelId(record.id);
    if (!id) continue;
    const configModelType = typeof record.config_model_type === "string" && record.config_model_type.trim()
      ? record.config_model_type.trim()
      : null;
    const thinkingDefault = typeof record.thinking_default === "boolean"
      ? record.thinking_default
      : null;
    capabilities[id] = {
      configModelType,
      thinkingDefault,
      reasoningLevels: normalizeStringList(record.reasoning_levels),
      reasoningEfforts: normalizeStringList(record.reasoning_efforts),
    };
  }
  return capabilities;
}

function normalizeConfiguredContextLimit(value: unknown): number {
  return Math.max(
    MIN_CONTEXT_TOKENS,
    Math.min(
      MAX_DISCOVERED_CONTEXT_TOKENS,
      Math.floor(Number(value) || 16_384),
    ),
  );
}

export function estimateLocalKvMiBPer1kTokens(input?: {
  readonly model?: string | null;
  readonly configModelType?: string | null;
}): number {
  const combined = `${String(input?.model || "").trim()} ${String(input?.configModelType || "").trim()}`.trim();
  if (!combined) return ESTIMATED_KV_MIB_PER_1K_TOKENS;
  const isSparseMoe = /_moe\b|\bmoe\b|(?:^|[-_])a\d+(?:\.\d+)?b(?:$|[-_])/i.test(combined);
  const isQuantized = /(?:^|[-_])(?:o?q[3-8][a-z0-9]*|[3-8]bit|fp8|int[48]|awq|gptq|mlx-[3-8]bit)(?:$|[-_])/i.test(combined);
  if (isSparseMoe) return isQuantized ? 72 : 96;
  const isLargeDense = /(?:^|[-_])(?:7[0-9]|8[0-9]|9[0-9]|[1-9]\d{2,})b(?:$|[-_])/i.test(combined);
  if (isLargeDense) return isQuantized ? 130 : 192;
  if (isQuantized) return 96;
  return ESTIMATED_KV_MIB_PER_1K_TOKENS;
}

function memoryContextCapacity(
  availableMemoryBytes: number,
  kvMiBPer1kTokens = ESTIMATED_KV_MIB_PER_1K_TOKENS,
): number {
  if (
    !Number.isFinite(availableMemoryBytes) ||
    availableMemoryBytes <= 0
  ) {
    return MIN_CONTEXT_TOKENS;
  }
  const reserve = Math.max(
    MIN_MEMORY_RESERVE_BYTES,
    availableMemoryBytes * MEMORY_RESERVE_RATIO,
  );
  const usableBytes = Math.max(0, availableMemoryBytes - reserve);
  const clampedDensity = Math.max(32, Math.min(512, kvMiBPer1kTokens));
  const estimatedTokens =
    (usableBytes / (clampedDensity * MIB)) * 1_000;
  const quantized = Math.floor(
    estimatedTokens / CONTEXT_TOKEN_QUANTUM,
  ) * CONTEXT_TOKEN_QUANTUM;
  return Math.max(
    MIN_CONTEXT_TOKENS,
    Math.min(MAX_DISCOVERED_CONTEXT_TOKENS, quantized),
  );
}

export function readWindowCharsForInputBudget(inputBudget: number): number {
  if (inputBudget <= 0) return 4_000;
  const chars = Math.floor(inputBudget * 0.45 * 2.5);
  return Math.max(4_000, Math.min(64_000, chars));
}

export function computeRuntimeContextBudget(input: {
  readonly configuredContextLimit: number;
  readonly providerContextLimit: number | null;
  readonly providerOutputLimit?: number | null;
  readonly modelLoaded: boolean | null;
  readonly preserveAssistantReasoning?: boolean | null;
  readonly availableMemoryBytes: number | null;
  readonly totalMemoryBytes?: number | null;
  readonly memoryPressureLevel?: SystemMemoryInfo["pressure_level"] | null;
  readonly reservedOutputTokens?: number;
  readonly model?: string | null;
  readonly configModelType?: string | null;
  readonly kvMiBPer1kTokens?: number;
}): RuntimeContextBudget {
  const configured = normalizeConfiguredContextLimit(
    input.configuredContextLimit,
  );
  const providerContextLimit = finitePositiveInteger(
    input.providerContextLimit,
  );
  const canUseProviderCapacity =
    providerContextLimit !== null && input.modelLoaded === true;
  const capabilityLimit = canUseProviderCapacity
    ? providerContextLimit
    : configured;
  const availableMemoryBytes =
    typeof input.availableMemoryBytes === "number" &&
      Number.isFinite(input.availableMemoryBytes)
      ? Math.max(0, input.availableMemoryBytes)
      : null;
  const totalMemoryBytes =
    typeof input.totalMemoryBytes === "number" &&
      Number.isFinite(input.totalMemoryBytes) &&
      input.totalMemoryBytes > 0
      ? input.totalMemoryBytes
      : null;
  const memoryPressureLevel =
    input.memoryPressureLevel === "normal" ||
      input.memoryPressureLevel === "warning" ||
      input.memoryPressureLevel === "critical"
      ? input.memoryPressureLevel
      : null;
  const kvDensity = input.kvMiBPer1kTokens ?? estimateLocalKvMiBPer1kTokens({
    model: input.model,
    configModelType: input.configModelType,
  });
  const contextLimit = availableMemoryBytes === null
    ? capabilityLimit
    : Math.min(
        capabilityLimit,
        memoryContextCapacity(availableMemoryBytes, kvDensity),
      );
  const providerOutputLimit = outputLimitFromModelRecord({
    max_output_tokens: input.providerOutputLimit,
  });
  const defaultBudgets = computeContextBudgets(contextLimit);
  const requestedOutputBudget =
    input.reservedOutputTokens === undefined
      ? providerOutputLimit === null
        ? undefined
        : Math.min(defaultBudgets.outputBudget, providerOutputLimit)
      : providerOutputLimit === null
        ? input.reservedOutputTokens
        : Math.min(input.reservedOutputTokens, providerOutputLimit);
  const budgets = requestedOutputBudget === undefined
    ? defaultBudgets
    : computeContextBudgets(contextLimit, requestedOutputBudget);
  const source = canUseProviderCapacity
    ? "provider_and_memory"
    : contextLimit < configured
      ? "memory"
      : "configured";

  return {
    contextLimit,
    outputBudget: budgets.outputBudget,
    inputBudget: budgets.inputBudget,
    readWindowChars: readWindowCharsForInputBudget(budgets.inputBudget),
    source,
    capabilityContextLimit: capabilityLimit,
    providerContextLimit,
    providerOutputLimit,
    preserveAssistantReasoning:
      typeof input.preserveAssistantReasoning === "boolean"
        ? input.preserveAssistantReasoning
        : null,
    availableMemoryBytes,
    totalMemoryBytes,
    memoryPressureLevel,
  };
}

export function isMemoryConstrainedRuntimeBudget(
  budget: RuntimeContextBudget | null | undefined,
): boolean {
  if (!budget || budget.availableMemoryBytes === null) return false;
  const capabilityLimit = budget.capabilityContextLimit ?? budget.providerContextLimit;
  if (typeof capabilityLimit !== "number" || !(budget.contextLimit < capabilityLimit)) {
    return false;
  }
  return (
    budget.memoryPressureLevel === "critical" ||
    budget.memoryPressureLevel === "warning" ||
    budget.contextLimit <= LOW_MEMORY_CONSTRAINED_CONTEXT_TOKENS
  );
}

export function reclassifyMemoryConstrainedBudgetError(
  error: unknown,
  budget: RuntimeContextBudget | null | undefined,
): unknown {
  if (!isRuntimeContextBudgetExceededError(error) || !isMemoryConstrainedRuntimeBudget(budget)) {
    return error;
  }
  const availableGb = budget && budget.availableMemoryBytes !== null
    ? `${(budget.availableMemoryBytes / GIB).toFixed(2)} GiB`
    : "unknown";
  const pressure = budget?.memoryPressureLevel ?? "unknown";
  return new RuntimeMemoryBudgetInsufficientError(
    `RUNTIME_MEMORY_BUDGET_INSUFFICIENT: available system memory (${availableGb}, pressure=${pressure}) constrained local context to ${budget?.contextLimit ?? 0} tokens (model/config capability ${budget?.capabilityContextLimit ?? budget?.providerContextLimit ?? 0}) and cannot fit the Run request`,
  );
}

/**
 * Retain standard assistant/tool pairs according to the Run's real input
 * budget. Counts scale with the transcript; the token-derived tool-content
 * allowance is the pressure boundary.
 */
export function boundRuntimeMessagesToContext(
  messages: readonly AgentMessage[],
  input: {
    readonly contextLimit: number;
    readonly reservedOutputTokens: number;
  },
): AgentMessage[] {
  const contextLimit = Math.max(
    MIN_CONTEXT_TOKENS,
    Math.floor(input.contextLimit),
  );
  const reservedOutputTokens = Math.max(
    1_024,
    Math.min(Math.floor(input.reservedOutputTokens), contextLimit),
  );
  const inputBudget = computeContextBudgets(contextLimit, reservedOutputTokens).inputBudget;
  if (
    estimateMessagesTokens(messages as TrimMessage[]) <= inputBudget
  ) {
    return [...messages];
  }
  let trailingInstructionStart = messages.length;
  while (
    trailingInstructionStart > 1 &&
    messages[trailingInstructionStart - 1]?.role === "system"
  ) {
    trailingInstructionStart -= 1;
  }
  const trailingInstructions = messages.slice(
    trailingInstructionStart,
  );
  const compactableMessages = messages.slice(
    0,
    trailingInstructionStart,
  );
  const instructionTokens = estimateMessagesTokens(
    trailingInstructions as TrimMessage[],
  );
  const compactableInputBudget = Math.max(
    1_000,
    inputBudget - instructionTokens,
  );
  const compacted = compactContextForExecuteRecovery(
    compactableMessages as TrimMessage[],
    {
      maxMessages: compactableMessages.length + 1,
      maxToolResultMessages: Math.max(
        1,
        compactableMessages.length,
      ),
      maxToolChars: Math.max(
        1_000,
        Math.floor(compactableInputBudget * 2.5 * 0.65),
      ),
      maxToolCallGroups: Math.max(
        1,
        compactableMessages.length,
      ),
      maxToolResultTokens: Math.max(
        360,
        Math.min(
          4_000,
          Math.floor(compactableInputBudget * 0.25),
        ),
      ),
      // Keep both the current objective and the latest runtime evidence
      // packet. This is a semantic anchor count, not a history/round limit.
      latestUserMessages: 2,
    },
  );
  return [
    ...(compacted.messages as AgentMessage[]),
    ...trailingInstructions,
  ];
}

/** Lossless pressure eviction. Tool calls and their receipts are atomic;
 * source bytes are either on the wire unchanged or absent, never cropped. */
export function boundRuntimeMessageGroupsToInputBudget(
  messages: readonly AgentMessage[],
  inputBudget: number,
  options: {
    readonly priorityToolCallIds?: ReadonlySet<string>;
    readonly reclaimPriorityToolCallIds?: ReadonlySet<string>;
    readonly secondaryPriorityToolCallIds?: ReadonlySet<string>;
    readonly hardBudgetToolCallIds?: ReadonlySet<string>;
    readonly priorityOrderByToolCallId?: ReadonlyMap<string, number>;
    readonly reclaimTargetBudget?: number;
    readonly priorityMessages?: ReadonlySet<AgentMessage>;
    readonly secondaryMessages?: ReadonlySet<AgentMessage>;
    readonly measureMessages?: (messages: AgentMessage[]) => number;
  } = {},
): AgentMessage[] {
  const budget = Math.max(0, Math.floor(inputBudget));
  const softBudget =
    typeof options.reclaimTargetBudget === "number" && Number.isFinite(options.reclaimTargetBudget)
      ? Math.max(0, Math.min(budget, Math.floor(options.reclaimTargetBudget)))
      : budget;
  const measureMessages = options.measureMessages || estimateMessagesTokens;
  const receiptIndices = new Map<string, number[]>();
  messages.forEach((message, index) => {
    if (message.role !== "tool" || !message.tool_call_id) return;
    receiptIndices.set(message.tool_call_id, [...(receiptIndices.get(message.tool_call_id) || []), index]);
  });
  const consumedIndices = new Set<number>();
  const groups: AgentMessage[][] = [];
  for (let index = 0; index < messages.length; index += 1) {
    if (consumedIndices.has(index)) continue;
    const message = messages[index]!;
    const group = [message];
    if (message.role === "assistant" && message.tool_calls?.length) {
      const ownedReceipts = message.tool_calls.flatMap((call) => receiptIndices.get(call.id) || [])
        .filter((receiptIndex) => receiptIndex > index).sort((left, right) => left - right);
      for (const receiptIndex of ownedReceipts) {
        group.push(messages[receiptIndex]!);
        consumedIndices.add(receiptIndex);
      }
    }
    groups.push(group);
  }
  const protectedGroups = new Set(groups.filter((group) => group[0]?.role === "system"));
  const userGroups = groups.filter((item) => item[0]?.role === "user");
  for (const group of userGroups.slice(-2)) protectedGroups.add(group);
  if (userGroups.some(group => group[0]?.runtimeGuidanceId)) {
    const objectiveGroup = [...userGroups].reverse().find(group => !group[0]?.runtimeGuidanceId);
    if (objectiveGroup) protectedGroups.add(objectiveGroup);
  }
  const primary = [...groups].reverse().filter(group => !options.secondaryMessages?.has(group[0]!));
  const latestToolGroup = primary.find(group => group[0]?.tool_calls?.length);
  if (latestToolGroup) protectedGroups.add(latestToolGroup);
  const latestContentGroup = primary.find(group => group[0]?.role !== "system");
  if (latestContentGroup) protectedGroups.add(latestContentGroup);
  if (measureMessages([...messages]) <= softBudget) return [...messages];
  // The selected narrative is still evictable and cannot displace exact
  // source or Skill receipt pairs under the same hard token bound.
  const groupPriority = (group: AgentMessage[]): number => {
    const first = group[0]!;
    if (first.tool_calls?.some(call => options.priorityToolCallIds?.has(call.id))) return 4;
    if (options.secondaryMessages?.has(first)) return -1;
    if (options.priorityMessages?.has(first)) return 3;
    if (first.tool_calls?.some(call => options.reclaimPriorityToolCallIds?.has(call.id))) return 2;
    if (first.tool_calls?.some(call => options.secondaryPriorityToolCallIds?.has(call.id))) return 1;
    return 0;
  };
  const groupIndex = new Map(groups.map((group, index) => [group, index]));
  const groupRecency = (group: AgentMessage[]): number => {
    const calls = group[0]?.tool_calls;
    if (calls?.length && options.priorityOrderByToolCallId?.size) {
      let best = -1;
      for (const call of calls) {
        const order = options.priorityOrderByToolCallId.get(call.id);
        if (order !== undefined && order > best) best = order;
      }
      if (best >= 0) return best;
    }
    return groupIndex.get(group) ?? 0;
  };
  // Fit whole pairs by relevance and recency. A large batch that cannot
  // fit should not evict smaller, older receipts that still can.
  const retained = new Set([...protectedGroups].flat());
  let result = messages.filter(message => retained.has(message));
  const candidates = groups.filter(group => !protectedGroups.has(group)).reverse()
    .sort((left, right) => groupPriority(right) - groupPriority(left) || groupRecency(right) - groupRecency(left));
  for (const group of candidates) {
    const first = group[0]!;
    const priority = groupPriority(group);
    const usesHardBudget = priority >= 4 || Boolean(
      first.tool_calls?.some(call => options.hardBudgetToolCallIds?.has(call.id)),
    );
    const groupBudget = usesHardBudget ? budget : softBudget;
    const candidate = messages.filter(message => retained.has(message) || group.includes(message));
    if (measureMessages(candidate) > groupBudget) continue;
    for (const message of group) retained.add(message);
    result = candidate;
  }
  if (measureMessages(result) > budget) {
    throw new RuntimeContextBudgetExceededError(
      "RUNTIME_CONTEXT_BUDGET_EXCEEDED: current objective, evidence and authority do not fit the Run input budget",
    );
  }
  return result;
}

function normalizedOpenAiBase(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

function normalizedNativeProviderBase(endpoint: string): string {
  return endpoint.trim()
    .replace(/\/+$/, "")
    .replace(/\/(?:api\/chat|api\/v1|v1)$/i, "");
}

function emptyLocalModelCapability(
  loaded: boolean | null = null,
): OpenAiLocalModelCapability {
  return {
    providerContextLimit: null,
    providerOutputLimit: null,
    loaded,
    preserveAssistantReasoning: null,
  };
}

function authorizationHeaders(
  apiKey: string,
): Record<string, string> {
  return apiKey
    ? { authorization: `Bearer ${apiKey}` }
    : {};
}

async function defaultRequestJson(
  url: string,
  headers: Record<string, string>,
): Promise<unknown> {
  const body = await invoke<string>("proxy_request", {
    url,
    method: "GET",
    headers: Object.keys(headers).length > 0 ? headers : null,
    body: null,
  });
  return JSON.parse(body);
}

async function readOpenAiLocalCapability(input: {
  readonly endpoint: string;
  readonly model: string;
  readonly apiKey: string;
  readonly requestJson: NonNullable<
    RuntimeContextBudgetDependencies["requestJson"]
  >;
}): Promise<OpenAiLocalModelCapability> {
  const base = normalizedOpenAiBase(input.endpoint);
  if (!base || !input.model) {
    return emptyLocalModelCapability();
  }
  const headers = authorizationHeaders(input.apiKey);
  const [models, status] = await Promise.allSettled([
    input.requestJson(`${base}/models`, headers),
    input.requestJson(`${base}/models/status`, headers),
  ]);
  if (models.status !== "fulfilled") {
    return emptyLocalModelCapability();
  }
  return parseOpenAiLocalModelCapability({
    model: input.model,
    modelsPayload: models.value,
    ...(status.status === "fulfilled"
      ? { statusPayload: status.value }
      : {}),
  });
}

async function readOllamaLocalCapability(input: {
  readonly endpoint: string;
  readonly model: string;
  readonly apiKey: string;
  readonly requestJson: NonNullable<
    RuntimeContextBudgetDependencies["requestJson"]
  >;
}): Promise<OpenAiLocalModelCapability> {
  const base = normalizedNativeProviderBase(input.endpoint);
  if (!base || !input.model) return emptyLocalModelCapability();
  try {
    const payload = await input.requestJson(
      `${base}/api/ps`,
      authorizationHeaders(input.apiKey),
    );
    const records =
      payload &&
        typeof payload === "object" &&
        Array.isArray((payload as { models?: unknown }).models)
        ? (payload as { models: unknown[] }).models
        : [];
    const expectedModel = modelId(input.model);
    const loadedRecord = records.find((candidate) => {
      if (
        !candidate ||
        typeof candidate !== "object" ||
        Array.isArray(candidate)
      ) return false;
      const record = candidate as Record<string, unknown>;
      return modelId(record.model) === expectedModel ||
        modelId(record.name) === expectedModel;
    });
    if (!loadedRecord) return emptyLocalModelCapability(false);
    return {
      providerContextLimit:
        contextLimitFromModelRecord(loadedRecord),
      providerOutputLimit: null,
      loaded: true,
      preserveAssistantReasoning: null,
    };
  } catch {
    return emptyLocalModelCapability();
  }
}

async function readLmStudioLocalCapability(input: {
  readonly endpoint: string;
  readonly model: string;
  readonly apiKey: string;
  readonly requestJson: NonNullable<
    RuntimeContextBudgetDependencies["requestJson"]
  >;
}): Promise<OpenAiLocalModelCapability> {
  const base = normalizedNativeProviderBase(input.endpoint);
  if (!base || !input.model) return emptyLocalModelCapability();
  try {
    const payload = await input.requestJson(
      `${base}/api/v1/models`,
      authorizationHeaders(input.apiKey),
    );
    const records =
      payload &&
        typeof payload === "object" &&
        Array.isArray((payload as { models?: unknown }).models)
        ? (payload as { models: unknown[] }).models
        : [];
    const expectedModel = modelId(input.model);
    let selectedRecord: Record<string, unknown> | null = null;
    let selectedInstance: Record<string, unknown> | null = null;
    for (const candidate of records) {
      if (
        !candidate ||
        typeof candidate !== "object" ||
        Array.isArray(candidate)
      ) continue;
      const record = candidate as Record<string, unknown>;
      const instances = Array.isArray(record.loaded_instances)
        ? record.loaded_instances.filter(
            (instance): instance is Record<string, unknown> =>
              !!instance &&
              typeof instance === "object" &&
              !Array.isArray(instance),
          )
        : [];
      const exactInstance = instances.find((instance) =>
        modelId(instance.id) === expectedModel
      ) || null;
      if (
        modelId(record.key) !== expectedModel &&
        !exactInstance
      ) continue;
      selectedRecord = record;
      selectedInstance = exactInstance || instances[0] || null;
      break;
    }
    if (!selectedRecord) return emptyLocalModelCapability(false);
    const instanceConfig =
      selectedInstance?.config &&
        typeof selectedInstance.config === "object" &&
        !Array.isArray(selectedInstance.config)
        ? selectedInstance.config
        : null;
    return {
      providerContextLimit:
        contextLimitFromModelRecord(instanceConfig),
      providerOutputLimit: null,
      loaded: selectedInstance !== null,
      preserveAssistantReasoning: null,
    };
  } catch {
    return emptyLocalModelCapability();
  }
}

function localProviderCapabilityReader(
  provider: unknown,
): typeof readOpenAiLocalCapability {
  const normalized = String(provider || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
  if (normalized === "ollama") return readOllamaLocalCapability;
  if (normalized === "lmstudio") return readLmStudioLocalCapability;
  return readOpenAiLocalCapability;
}

/**
 * Admission may fall back to configuration. Refreshing the same local model
 * needs positive evidence of both loaded capacity and available memory.
 */
export async function resolveRuntimeContextBudget(
  config: RuntimeContextConfigLike,
  dependencies: RuntimeContextBudgetDependencies = {},
  refreshFrom?: RuntimeContextBudget,
): Promise<RuntimeContextBudget | null> {
  const local = config.local || {};
  const configuredContextLimit = normalizeConfiguredContextLimit(
    local.contextLimit,
  );
  if (config.activeProfile === "cloud") {
    return null;
  }
  const endpoint = String(local.endpoint || "").trim();
  const model = String(local.model || "").trim();
  if (!endpoint || !model) {
    return refreshFrom ?? computeRuntimeContextBudget({
      configuredContextLimit,
      providerContextLimit: null,
      modelLoaded: null,
      availableMemoryBytes: null,
    });
  }
  const getMemory = dependencies.getSystemMemory || getSystemMemory;
  const requestJson = dependencies.requestJson || defaultRequestJson;
  const readCapability = localProviderCapabilityReader(local.provider);
  const [memory, capability] = await Promise.allSettled([
    getMemory(),
    readCapability({
      endpoint,
      model,
      apiKey: String(local.apiKey || ""),
      requestJson,
    }),
  ]);
  // A zero sample is real memory pressure. Prefer the exact native value to
  // the display estimate even when the latter is nonzero.
  const availableMemoryBytes = memory.status === "fulfilled"
    ? memory.value.available_bytes ?? Number(memory.value.available_gb) * GIB
    : null;
  const rawTotalMemoryBytes = memory.status === "fulfilled"
    ? memory.value.total_bytes ?? Number(memory.value.total_gb) * GIB
    : null;
  const totalMemoryBytes =
    typeof rawTotalMemoryBytes === "number" &&
      Number.isFinite(rawTotalMemoryBytes) &&
      rawTotalMemoryBytes > 0
      ? rawTotalMemoryBytes
      : null;
  const memoryPressureLevel = memory.status === "fulfilled"
    ? memory.value.pressure_level ?? null
    : null;
  const modelCapability = capability.status === "fulfilled" ? capability.value : null;
  if (refreshFrom && (
    !modelCapability?.loaded || !modelCapability.providerContextLimit ||
    memory.status !== "fulfilled" || !Number.isFinite(availableMemoryBytes) ||
    memory.value.pressure_level === "critical" || memory.value.pressure_level === "warning"
  )) return refreshFrom;
  return computeRuntimeContextBudget({
    configuredContextLimit,
    providerContextLimit: modelCapability?.providerContextLimit ?? null,
    providerOutputLimit: modelCapability?.providerOutputLimit ?? refreshFrom?.providerOutputLimit,
    modelLoaded: modelCapability?.loaded ?? null,
    preserveAssistantReasoning:
      modelCapability?.preserveAssistantReasoning ?? refreshFrom?.preserveAssistantReasoning,
    availableMemoryBytes,
    totalMemoryBytes,
    memoryPressureLevel,
    model: local.model,
    configModelType: modelCapability?.configModelType ?? null,
  });
}
