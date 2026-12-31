import { estimateTokens } from "./contextTrim";
import { tokenCount, type ProviderTokenUsage } from "./providerTokenUsage";
import { sha256Hex } from "./sha256";

type ContextSections = Partial<Record<"workspaceRules" | "skillCatalog" | "skillBody", string>>;

export interface ProviderContextAudit {
  readonly runId: string;
  readonly turnId: string;
  readonly parentRunId?: string | null;
  readonly commandKey: string;
  readonly lane: "main" | "plan" | "child";
  readonly compacted?: boolean;
  readonly disposition?: string;
  readonly attempt?: "initial" | "reasoning_retry" | "input_retry" | "transport_retry";
  readonly laneWaitMs?: number;
  readonly attemptId?: string;
  readonly sections?: () => ContextSections;
  readonly isMcpTool?: (name: string) => boolean;
  readonly log: (event: string, data: Record<string, unknown>) => void;
}

export type ProviderContextAuditProtocol = "ollama" | "gemini" | "openai_responses" | "anthropic" | "openai_chat";

type JsonRecord = Record<string, unknown>;
type PrefixChange = "model" | "endpoint" | "protocol" | "tool_order" | "tool_schema" |
  "compaction" | "system_context" | "message_history" | "request_options";

interface RequestShape {
  readonly dispatchSequence: number;
  readonly model: string;
  readonly endpoint: string;
  readonly protocol: string;
  readonly system: string;
  readonly messages: readonly string[];
  readonly tools: readonly string[];
  readonly options: string;
  readonly systemTokens: number;
  readonly toolTokenEstimates: readonly number[];
  readonly messageTokenEstimates: readonly number[];
  readonly estimatedInputTokens: number;
}

export interface ProviderDispatchTiming {
  firstModelMs?: number;
  firstChunkMs?: number;
  firstToolMs?: number;
  firstTextMs?: number;
  reasoningBudgetMs?: number;
  requestTimeoutMs?: number;
  outcome?: "returned" | "retry" | "failed" | "aborted" | "client_stop";
  stopReason?: "reasoning_char_limit" | "reasoning_only_timeout" | "reasoning_repetition" | "action_char_limit";
}

function dispatchTimingFields(timing?: ProviderDispatchTiming) {
  if (!timing) return {};
  const { firstModelMs, firstChunkMs, firstToolMs, firstTextMs, reasoningBudgetMs, requestTimeoutMs } = timing;
  const durations = { firstModelMs, firstChunkMs, firstToolMs, firstTextMs, reasoningBudgetMs, requestTimeoutMs };
  const { outcome, stopReason } = timing;
  return {
    ...Object.fromEntries(Object.entries(durations).filter(([, value]) => value != null && Number.isFinite(value) && value >= 0)),
    ...(outcome && ["returned", "retry", "failed", "aborted", "client_stop"].includes(outcome) && { outcome }),
    ...(stopReason && ["reasoning_char_limit", "reasoning_only_timeout", "reasoning_repetition", "action_char_limit"].includes(stopReason) && { stopReason }),
  };
}

const previousRequests = new Map<string, RequestShape>();
let sequence = 0;
const processId = Math.random().toString(36).slice(2, 12);

function record(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function serialized(value: unknown): string {
  return JSON.stringify(value) ?? "";
}

function estimatePromptTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  let inlineImages = 0;
  const text = JSON.stringify(value, function (key, entry: unknown) {
    if (key === "images" && Array.isArray(entry) && entry.every(image => typeof image === "string")) {
      inlineImages += entry.length;
      return entry.map(() => "[inline image]");
    }
    if (typeof entry === "string" && (entry.startsWith("data:image/") ||
        (key === "data" && String(this.media_type ?? this.mime_type ?? this.mimeType ?? "").startsWith("image/")))) {
      inlineImages++;
      return "[inline image]";
    }
    return entry;
  }) ?? "";
  return estimateTokens(text) + inlineImages * 1000;
}

function sameItems(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function toolName(value: unknown): string {
  const tool = record(value);
  return String(record(tool.function).name ?? tool.name ?? "");
}

function textParts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textParts);
  const item = record(value);
  if (typeof item.text === "string") return [item.text];
  const content = item.parts ?? item.content;
  return content === undefined ? [] : textParts(content);
}

const TEXT_TOOL_CATALOG = "[runtime-v2 allowed tool catalog]\n";

function readTextToolCatalog(systemTexts: readonly string[]): { entries: unknown[]; incomplete: boolean } {
  const catalog = systemTexts.flatMap(text => {
    const offset = text.lastIndexOf(TEXT_TOOL_CATALOG);
    return offset < 0 ? [] : [text.slice(offset + TEXT_TOOL_CATALOG.length).split("\n", 1)[0]];
  })[0];
  if (catalog === undefined) return { entries: [], incomplete: false };
  try {
    return { entries: array(JSON.parse(catalog)), incomplete: false };
  } catch {
    return { entries: [], incomplete: true };
  }
}

function endpointIdentity(url: string): string {
  try {
    const endpoint = new URL(url);
    return `${endpoint.origin}${endpoint.pathname}`;
  } catch {
    return url.split(/[?#]/u)[0] ?? "";
  }
}

function loadedSkillBodyTokens(history: readonly unknown[]): number {
  const loadCalls = new Set<string>();
  let tokens = 0;
  for (const message of history) {
    const item = record(message);
    const items = [item, ...array(item.tool_calls), ...array(item.content)];
    for (const part of items.map(record)) {
      if (toolName(part) === "load_skill") {
        const id = part.call_id ?? part.id;
        if (typeof id === "string") loadCalls.add(id);
      }
      const resultId = part.role === "tool" ? part.tool_call_id : part.type === "tool_result" ? part.tool_use_id :
        part.type === "function_call_output" ? part.call_id : undefined;
      const result = part.output ?? part.content;
      if (typeof resultId !== "string" || !loadCalls.has(resultId) || typeof result !== "string") continue;
      try {
        const receipt = record(JSON.parse(result));
        if ((receipt.type === "skill.loaded" || receipt.type === "skill.resource") && typeof receipt.content === "string") {
          tokens += estimateTokens(receipt.content);
        }
      } catch { /* Ordinary text and rejected tool results have no typed Skill body. */ }
    }
  }
  return tokens;
}

/** Shapes are compared only inside this process. No text, names, endpoints or digests enter the diagnostic. */
export function beginProviderContextAudit(
  audit: ProviderContextAudit,
  body: JsonRecord,
  model: string,
  url: string,
  protocol: ProviderContextAuditProtocol,
  streamId?: string,
  dispatchedAt = Date.now(),
): (usage?: ProviderTokenUsage, result?: { toolCalls: readonly { name: string }[] }, timing?: ProviderDispatchTiming) => void {
  const dispatchSequence = ++sequence;
  const promptBody = protocol === "gemini" && "request" in body ? record(body.request) : body;
  const { messages, input, contents, system, instructions, systemInstruction, tools, ...settings } = promptBody;
  const history = array(messages ?? input ?? contents);
  const systemTexts = [
    ...textParts(system ?? instructions ?? systemInstruction),
    ...history.flatMap(message => {
      const item = record(message);
      return item.role === "system" || item.role === "developer" ? textParts(item.content ?? item.parts) : [];
    }),
  ];
  const nativeTools = array(tools);
  const textCatalog = readTextToolCatalog(systemTexts);
  const toolEntries = nativeTools.length ? nativeTools : textCatalog.entries;
  const schemaEntries = toolEntries.map(entry => [toolName(entry), serialized(entry)] as const);
  const mcpEntries = schemaEntries.filter(([name]) => name && audit.isMcpTool?.(name));
  const mcpSchemaTokens = textCatalog.incomplete ? null : mcpEntries.reduce((sum, [, schema]) => sum + estimateTokens(schema), 0);
  const digest = (value: unknown) => sha256Hex(`${processId}\u0000${serialized(value)}`);
  const firstMessage = record(history[0]);
  const systemValue = system ?? instructions ?? systemInstruction ??
    (firstMessage.role === "system" || firstMessage.role === "developer" ? firstMessage.content : undefined);
  const estimatedInputTokens = estimatePromptTokens({ messages, input, contents, system, instructions, systemInstruction, tools });
  const shape: RequestShape = {
    dispatchSequence,
    model: digest(model), endpoint: digest(endpointIdentity(url)), protocol,
    system: digest(systemValue),
    messages: history.map(digest), tools: schemaEntries.map(([, schema]) => digest(schema)),
    options: digest(settings),
    systemTokens: systemValue === undefined ? 0 : estimatePromptTokens(systemValue),
    toolTokenEstimates: schemaEntries.map(([, schema]) => estimateTokens(schema)),
    messageTokenEstimates: history.map(msg => estimatePromptTokens(msg)),
    estimatedInputTokens,
  };
  const scope = JSON.stringify([audit.turnId, audit.runId, audit.attemptId]);
  const previous = previousRequests.get(scope);
  previousRequests.delete(scope);
  previousRequests.set(scope, shape);
  if (previousRequests.size > 64) previousRequests.delete(previousRequests.keys().next().value!);

  const prefixChanges: PrefixChange[] = [];
  let commonMessageCount: number | null = null;
  let commonPrefixEstimatedTokens: number | undefined;
  let prefixLossEstimatedTokens: number | undefined;
  if (previous) {
    if (previous.model !== shape.model) prefixChanges.push("model");
    if (previous.endpoint !== shape.endpoint) prefixChanges.push("endpoint");
    if (previous.protocol !== protocol) prefixChanges.push("protocol");
    if (!sameItems(previous.tools, shape.tools)) {
      prefixChanges.push(sameItems([...previous.tools].sort(), [...shape.tools].sort()) ? "tool_order" : "tool_schema");
    }
    // A shorter wire history or an already shortened sticky prefix does
    // not imply that the decision workset was rebuilt on this dispatch.
    if (audit.compacted) prefixChanges.push("compaction");
    if (previous.system !== shape.system) prefixChanges.push("system_context");
    commonMessageCount = 0;
    while (commonMessageCount < Math.min(previous.messages.length, shape.messages.length) &&
        previous.messages[commonMessageCount] === shape.messages[commonMessageCount]) commonMessageCount++;
    // A pure trim has no changed message inside the shared span.
    if (commonMessageCount < Math.min(previous.messages.length, shape.messages.length)) prefixChanges.push("message_history");
    if (previous.options !== shape.options) prefixChanges.push("request_options");

    commonPrefixEstimatedTokens = 0;
    if (previous.model === shape.model && previous.endpoint === shape.endpoint &&
        previous.protocol === protocol && previous.system === shape.system) {
      const toolsMatch = sameItems(previous.tools, shape.tools);
      if (toolsMatch && commonMessageCount === previous.messages.length) {
        commonPrefixEstimatedTokens = previous.estimatedInputTokens;
      } else {
        let commonTools = 0;
        if (!toolsMatch) {
          while (commonTools < Math.min(previous.tools.length, shape.tools.length) &&
              previous.tools[commonTools] === shape.tools[commonTools]) {
            commonTools++;
          }
        }
        const retainedTokens = previous.systemTokens +
          previous.toolTokenEstimates.slice(0, toolsMatch ? previous.toolTokenEstimates.length : commonTools).reduce((a, b) => a + b, 0) +
          (toolsMatch ? previous.messageTokenEstimates.slice(0, commonMessageCount).reduce((a, b) => a + b, 0) : 0);
        const componentTotal = previous.systemTokens +
          previous.toolTokenEstimates.reduce((a, b) => a + b, 0) +
          previous.messageTokenEstimates.reduce((a, b) => a + b, 0);
        commonPrefixEstimatedTokens = componentTotal > 0
          ? Math.min(previous.estimatedInputTokens, Math.round((retainedTokens * previous.estimatedInputTokens) / componentTotal))
          : 0;
      }
    }
    prefixLossEstimatedTokens = Math.max(0, previous.estimatedInputTokens - commonPrefixEstimatedTokens);
  }
  const historyChange = !previous ? "initial" :
    commonMessageCount! < Math.min(previous.messages.length, shape.messages.length) ? "rewrite" :
    shape.messages.length > previous.messages.length ? "append" :
    shape.messages.length < previous.messages.length ? "trim" : "identical";

  const sections = audit.sections?.();
  function sectionTokens(section: string | undefined): number {
    return section && systemTexts.some(text => text.includes(section)) ? estimateTokens(section) : 0;
  }
  const estimates = {
    workspaceRules: sectionTokens(sections?.workspaceRules),
    skillCatalog: sectionTokens(sections?.skillCatalog),
    skillBody: sectionTokens(sections?.skillBody) + loadedSkillBodyTokens(history),
    mcpSchema: mcpSchemaTokens,
  };
  const mcpSchemas = mcpEntries.map(([name, schema]) => ({ name, estimatedTokens: estimateTokens(schema) }));
  const identity = { processId, dispatchSequence, turnId: audit.turnId, runId: audit.runId };
  audit.log("runtime_v2_provider_context_audit", {
    schemaVersion: 1, ...identity, dispatchedAt, streamId: streamId ?? null,
    parentRunId: audit.parentRunId ?? null, commandKey: audit.commandKey, lane: audit.lane, protocol,
    previousDispatchSequence: previous?.dispatchSequence ?? null, prefixChanges, commonMessageCount,
    historyChange,
    ...(commonPrefixEstimatedTokens !== undefined ? { commonPrefixEstimatedTokens, prefixLossEstimatedTokens } : {}),
    ...(historyChange === "rewrite" || historyChange === "trim" ? { firstChangedMessageIndex: commonMessageCount } : {}),
    ...(audit.disposition && { disposition: audit.disposition }),
    ...(audit.attempt && { attempt: audit.attempt }),
    messageCount: history.length, toolCount: toolEntries.length, estimatedInputTokens, estimates,
    mcpSchemaCount: textCatalog.incomplete ? null : mcpSchemas.length,
  });
  return (usage, result, timing) => {
    const inputTokens = tokenCount(usage?.inputTokens) ?? null;
    const cached = tokenCount(usage?.cachedInputTokens);
    const cachedInputTokens = inputTokens !== null && cached !== undefined && cached <= inputTokens ? cached : null;
    const requestedTools = result && !textCatalog.entries.length ? new Set(result.toolCalls.map(call => call.name)) : null;
    const schemasWithoutCall = requestedTools ? mcpSchemas.filter(schema => !requestedTools.has(schema.name)) : null;
    audit.log("runtime_v2_provider_context_audit_settled", {
      schemaVersion: 1, ...identity,
      mcpSchemasWithoutCall: textCatalog.incomplete ? null : schemasWithoutCall?.length ?? null,
      estimatedMcpTokensWithoutCall: textCatalog.incomplete ? null : schemasWithoutCall?.reduce((sum, schema) => sum + schema.estimatedTokens, 0) ?? null,
      inputTokens, cachedInputTokens, outputTokens: tokenCount(usage?.outputTokens) ?? null,
      uncachedInputTokens: inputTokens !== null && cachedInputTokens !== null ? inputTokens - cachedInputTokens : null,
      elapsedMs: Math.max(0, Date.now() - dispatchedAt), responseObserved: !!result,
      ...(audit.laneWaitMs !== undefined && { laneWaitMs: audit.laneWaitMs }),
      ...dispatchTimingFields(timing),
    });
  };
}
