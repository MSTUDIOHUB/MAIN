import { invoke } from "@tauri-apps/api/core";
import {
  normalizeCloudProtocol,
  resolveEffectiveCloudApiFormat,
  type CloudApiProtocol,
  type CloudAuthMode,
  type OpenAiApiFormat,
} from "./cloudProtocol";
import { estimateMessagesTokens, type TrimMessage } from "./contextTrim";
import { normalizeOpenAiNativeToolPreambles } from "./providerCompatibility";

export const OMLX_RUNTIME_NOTE_MARKER = "[MAIN_RUNTIME_NOTE]";
const RUNTIME_NOTE_PREFIX = `${OMLX_RUNTIME_NOTE_MARKER}\nMAIN supplied this runtime context under the current request and existing authorization.\n`;
const PROBE_TIMEOUT_MS = 1_500;
const RETRY_DELAY_MS = 30_000;
const MAX_CACHED_TARGETS = 32;

interface OmlxCompatibilityEntry {
  result?: boolean;
  retryAfter?: number;
  inFlight?: Promise<boolean>;
}

const omlxCompatibilityRegistry = new Map<string, OmlxCompatibilityEntry>();

type RuntimeNoteMessage = Pick<TrimMessage, "role" | "content"> & { runtimeSystemOrigin?: string };

export interface OmlxCompatibilitySettingsLike {
  readonly provider?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly useRustProxy?: boolean;
  readonly apiProtocol?: CloudApiProtocol;
  readonly apiFormat?: OpenAiApiFormat;
  readonly authMode?: CloudAuthMode;
}

interface ProbeRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Record<string, string>;
  readonly body?: Record<string, unknown>;
  readonly timeoutMs: number;
}

export interface OmlxCompatibilityDependencies {
  readonly fetchImpl?: typeof fetch;
  readonly requestJson?: (input: ProbeRequest) => Promise<unknown>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

function normalizedOmlxBase(endpoint: string | undefined): string {
  const base = String(endpoint || "").trim().replace(/\/+$/, "");
  return base && !/\/v1$/i.test(base) ? `${base}/v1` : base;
}

function targetFor(settings: OmlxCompatibilitySettingsLike | undefined) {
  if (!settings || String(settings.provider || "").trim().toLowerCase() !== "omlx" ||
      normalizeCloudProtocol(settings.apiProtocol) !== "openai" ||
      resolveEffectiveCloudApiFormat({ protocol: settings.apiProtocol, apiFormat: settings.apiFormat, authMode: settings.authMode }) !== "chat_completions") return null;
  const base = normalizedOmlxBase(settings.baseUrl);
  const model = String(settings.model || "").trim();
  return base && model ? { base, model, key: JSON.stringify([base, model]) } : null;
}

function compatibilityEntry(key: string): OmlxCompatibilityEntry {
  const entry = omlxCompatibilityRegistry.get(key) || {};
  omlxCompatibilityRegistry.delete(key);
  omlxCompatibilityRegistry.set(key, entry);
  if (omlxCompatibilityRegistry.size > MAX_CACHED_TARGETS) {
    const oldest = omlxCompatibilityRegistry.keys().next().value;
    if (oldest !== undefined) omlxCompatibilityRegistry.delete(oldest);
  }
  return entry;
}

export function setOmlxOutboundCacheCompatibilityForTest(
  endpoint: string,
  model: string,
  state: { readonly projectDynamicSystemNotesToUser: boolean },
): void {
  const target = targetFor({ provider: "omlx", baseUrl: endpoint, model });
  if (target) compatibilityEntry(target.key).result = state.projectDynamicSystemNotesToUser;
}

export function resetOmlxOutboundCacheCompatibilityForTest(): void {
  omlxCompatibilityRegistry.clear();
}

function isRuntimeNote(message: RuntimeNoteMessage): boolean {
  return message.role === "system" && message.runtimeSystemOrigin === "main_runtime_v2";
}

export function hasNonLeadingMainDynamicSystemMessage(messages: readonly RuntimeNoteMessage[]): boolean {
  const firstConversationMessage = messages.findIndex((message) => message.role !== "system");
  return firstConversationMessage >= 0 && messages.slice(firstConversationMessage + 1).some(isRuntimeNote);
}

/** Project only provider-bound MAIN notes. Run history and source receipts keep their original roles and bytes. */
export function projectOmlxOutboundMessages<T extends RuntimeNoteMessage>(messages: readonly T[]): T[] {
  let seenConversation = false;
  return messages.map((message) => {
    if (message.role !== "system") seenConversation = true;
    if (!seenConversation || !isRuntimeNote(message)) return message;
    const { runtimeSystemOrigin: _origin, ...rest } = message;
    const content = typeof message.content === "string"
      ? `${RUNTIME_NOTE_PREFIX}${message.content}`
      : [{ type: "text" as const, text: RUNTIME_NOTE_PREFIX }, ...message.content];
    return { ...rest, role: "user", content } as T;
  });
}

/** Use the same projection and native preamble expansion as provider dispatch. */
export function estimateOmlxOutboundMessageTokens(messages: readonly TrimMessage[]): number {
  const projected = projectOmlxOutboundMessages(messages);
  const expanded = normalizeOpenAiNativeToolPreambles(projected.map((message) => ({ ...message })));
  return estimateMessagesTokens(expanded as unknown as TrimMessage[]);
}

function sharedTokenPrefixRatio(left: readonly number[], right: readonly number[]): number {
  const limit = Math.min(left.length, right.length);
  let count = 0;
  while (count < limit && left[count] === right[count]) count += 1;
  return count / Math.max(left.length, right.length);
}

function extractTokenIds(payload: unknown): number[] | null {
  if (!payload || typeof payload !== "object") return null;
  const tokens = (payload as { tokens?: unknown }).tokens;
  return Array.isArray(tokens) && tokens.length > 0 &&
    tokens.every((item) => Number.isSafeInteger(item) && item >= 0) ? tokens : null;
}

function extractLoadedStatus(status: unknown, model: string): boolean | null {
  const value = status as { models?: unknown; data?: unknown } | null | undefined;
  const records = value?.models ?? value?.data ?? status;
  if (!Array.isArray(records)) return null;
  const exact = records.find((item) => item && String(item.id ?? item.model ?? item.model_id ?? item.name ?? "").trim() === model);
  if (exact?.is_loading === true) return false;
  return typeof exact?.loaded === "boolean" ? exact.loaded : null;
}

async function requestJson(input: ProbeRequest, settings: OmlxCompatibilitySettingsLike, dependencies: OmlxCompatibilityDependencies): Promise<unknown> {
  if (dependencies.requestJson) return dependencies.requestJson(input);
  const headers = {
    ...input.headers,
    ...(input.body ? { "content-type": "application/json" } : {}),
  };
  const body = input.body ? JSON.stringify(input.body) : undefined;
  if (settings.useRustProxy && !dependencies.fetchImpl) {
    const requestId = `omlx-compat-${globalThis.crypto.randomUUID()}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        invoke<string>("proxy_request", { url: input.url, method: input.method, headers, body: body ?? null, requestId }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void invoke("cancel_proxy_request", { requestId }).catch(() => {});
            reject(new Error("oMLX compatibility probe timed out"));
          }, input.timeoutMs);
        }),
      ]);
      return JSON.parse(response);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  const fetchImpl = dependencies.fetchImpl || globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    const response = await fetchImpl(input.url, { method: input.method, headers, body, signal: controller.signal });
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function httpStatus(reason: unknown): number | undefined {
  if (reason && typeof reason === "object" && "status" in reason && typeof reason.status === "number") return reason.status;
  return Number(String(reason).match(/\bHTTP(?: status(?: client error)?\s*\()?[ :]*(\d{3})\b/i)?.[1]) || undefined;
}

const sharedHistory: TrimMessage[] = [
  { role: "system", content: `${"Stable runtime contract and rules. ".repeat(36)}end` },
  { role: "user", content: "Inspect the fixture and apply the requested fix." },
  { role: "assistant", content: "", tool_calls: [{
    id: "call_probe_1",
    type: "function",
    function: { name: "read_file", arguments: '{"path":"Fixture.cs"}' },
  }] },
  { role: "tool", tool_call_id: "call_probe_1", content: `${"1: public class Fixture { private int _count = 0; }\n".repeat(36)}// end` },
  // After a tool result oMLX can convert a trailing system message on its
  // own. Ordinary assistant prose is the placement that can force hoisting.
  { role: "assistant", content: "The source is ready for the next decision." },
];

const probeTools = [{ type: "function", function: {
  name: "read_file", description: "Read the fixture", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
} }];

async function probeTokenPrefix(tokenize: (messages: readonly TrimMessage[]) => Promise<unknown>): Promise<boolean | null> {
  const variants = ["alpha", "beta"].map((variant) => [
    ...sharedHistory,
    { role: "system" as const, runtimeSystemOrigin: "main_runtime_v2", content: `Prepare the exact next action. Decision ${variant}.` },
  ]);
  const [sysA, sysB, noteA, noteB] = await Promise.allSettled([
    ...variants.map(tokenize),
    ...variants.map((messages) => tokenize(projectOmlxOutboundMessages(messages))),
  ]);
  if ([sysA, sysB, noteA, noteB].every((result) =>
    result.status === "rejected" && [404, 405, 501].includes(httpStatus(result.reason) ?? 0))) return false;
  const tokenIds = (result: PromiseSettledResult<unknown>) => result.status === "fulfilled" ? extractTokenIds(result.value) : null;
  const leftNote = tokenIds(noteA), rightNote = tokenIds(noteB);
  if (!leftNote || !rightNote) return null;
  const leftSystem = tokenIds(sysA), rightSystem = tokenIds(sysB);
  const compatibleNote = sharedTokenPrefixRatio(leftNote, rightNote) >= 0.9;
  if (leftSystem && rightSystem) return compatibleNote && sharedTokenPrefixRatio(leftSystem, rightSystem) < 0.75;
  const rejectedSystemPlacement = [sysA, sysB].every((result) =>
    result.status === "rejected" && [400, 422].includes(httpStatus(result.reason) ?? 0));
  return rejectedSystemPlacement ? compatibleNote : null;
}

async function awaitProbe(probe: Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  if (!signal) return probe;
  if (signal.aborted) return false;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([probe, new Promise<false>((resolve) => {
      abort = () => resolve(false);
      signal.addEventListener("abort", abort, { once: true });
    })]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

/** Capability is scoped to this endpoint/model and is separate from the Run's context capacity. */
export async function ensureOmlxOutboundCacheCompatibility(
  settings: OmlxCompatibilitySettingsLike | undefined,
  dependencies: OmlxCompatibilityDependencies = {},
): Promise<boolean> {
  const target = targetFor(settings);
  if (!settings || !target || dependencies.signal?.aborted) return false;
  const entry = compatibilityEntry(target.key);
  if (entry.result !== undefined) return entry.result;
  if ((entry.retryAfter ?? 0) > Date.now()) return false;
  if (entry.inFlight) return awaitProbe(entry.inFlight, dependencies.signal);

  const timeoutMs = Math.max(200, Math.min(5_000, dependencies.timeoutMs ?? PROBE_TIMEOUT_MS));
  const headers: Record<string, string> = settings.apiKey ? { authorization: `Bearer ${settings.apiKey}` } : {};
  const send = (route: string, body?: Record<string, unknown>) => requestJson({
    url: `${target.base}/${route}`, method: body ? "POST" : "GET", headers, body, timeoutMs,
  }, settings, dependencies);
  const probe = (async () => {
    try {
      // Tokenization may load a model. Only a fresh status for the exact
      // selected model can permit probing; successful inference is not proof.
      const loaded = extractLoadedStatus(await send("models/status"), target.model);
      if (loaded === false) return false;
      if (loaded === true) {
        const result = await probeTokenPrefix((messages) => send("tokenize", {
          model: target.model, messages, tools: probeTools, add_generation_prompt: true,
        }));
        if (result !== null) {
          entry.result = result;
          return result;
        }
      }
    } catch (error) {
      if ([404, 405, 501].includes(httpStatus(error) ?? 0)) {
        entry.result = false;
        return false;
      }
    }
    entry.retryAfter = Date.now() + RETRY_DELAY_MS;
    return false;
  })();
  entry.inFlight = probe;
  void probe.finally(() => { delete entry.inFlight; });
  return awaitProbe(probe, dependencies.signal);
}
