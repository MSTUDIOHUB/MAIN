import { invoke } from "@tauri-apps/api/core";
import {
  parseOmlxModelReasoningCapabilities,
  type OmlxModelReasoningCapability,
} from "./runtimeContextBudget";

interface CacheEntry {
  capabilities: Record<string, OmlxModelReasoningCapability>;
  fetchedAt: number;
}

const NON_EMPTY_TTL_MS = 60_000;
const EMPTY_TTL_MS = 10_000;

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<Record<string, OmlxModelReasoningCapability>>>();
const listeners = new Set<() => void>();

function normalizeEndpoint(endpoint: string): string {
  return String(endpoint || "").trim().replace(/\/+$/, "");
}

function makeCacheKey(endpoint: string, apiKey?: string): string {
  return `${normalizeEndpoint(endpoint)}|${apiKey || ""}`;
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getCachedOmlxReasoningCapabilities(
  endpoint: string,
  apiKey?: string,
): Record<string, OmlxModelReasoningCapability> {
  const ep = normalizeEndpoint(endpoint);
  if (!ep) return {};
  return cache.get(makeCacheKey(ep, apiKey))?.capabilities ?? {};
}

export function setCachedOmlxReasoningCapabilities(
  endpoint: string,
  apiKey: string | undefined,
  capabilities: Record<string, OmlxModelReasoningCapability>,
): void {
  const ep = normalizeEndpoint(endpoint);
  if (!ep) return;
  const key = makeCacheKey(ep, apiKey);
  const prev = cache.get(key)?.capabilities;
  const changed = JSON.stringify(prev ?? {}) !== JSON.stringify(capabilities);
  cache.set(key, { capabilities, fetchedAt: Date.now() });
  if (changed) notifyListeners();
}

export function clearOmlxReasoningCapabilitiesCache(): void {
  const hadEntries = cache.size > 0;
  cache.clear();
  inFlight.clear();
  if (hadEntries) notifyListeners();
}

export function subscribeOmlxReasoningCapabilities(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function ensureOmlxReasoningCapabilities(
  endpoint: string,
  apiKey?: string,
  options?: { force?: boolean; ttlMs?: number },
): Promise<Record<string, OmlxModelReasoningCapability>> {
  const ep = normalizeEndpoint(endpoint);
  if (!ep) return {};
  const key = makeCacheKey(ep, apiKey);
  const existing = cache.get(key);
  const now = Date.now();
  const hasEntries = !!existing && Object.keys(existing.capabilities).length > 0;
  const ttl = options?.ttlMs ?? (hasEntries ? NON_EMPTY_TTL_MS : EMPTY_TTL_MS);
  if (existing && !options?.force && now - existing.fetchedAt < ttl) {
    return existing.capabilities;
  }

  const pending = inFlight.get(key);
  if (pending) return pending;

  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    return existing?.capabilities ?? {};
  }

  const statusUrl = `${ep.endsWith("/v1") ? ep : `${ep}/v1`}/models/status`;
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : null;

  const request = invoke<string>("proxy_request", {
    url: statusUrl,
    method: "GET",
    headers,
    body: null,
  })
    .then((raw) => {
      const parsed = parseOmlxModelReasoningCapabilities(JSON.parse(raw));
      setCachedOmlxReasoningCapabilities(ep, apiKey, parsed);
      return parsed;
    })
    .catch(() => {
      const prev = cache.get(key)?.capabilities;
      if (!prev || Object.keys(prev).length === 0) {
        setCachedOmlxReasoningCapabilities(ep, apiKey, {});
        return {};
      }
      cache.set(key, { capabilities: prev, fetchedAt: Date.now() });
      return prev;
    })
    .finally(() => {
      inFlight.delete(key);
    });

  inFlight.set(key, request);
  return request;
}
