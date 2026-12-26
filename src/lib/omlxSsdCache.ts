import { invoke, isTauri } from "@tauri-apps/api/core";

export interface OmlxSsdCacheTarget {
  readonly endpoint?: string;
  readonly apiKey?: string;
}

export interface OmlxSsdCacheStats {
  readonly totalSizeBytes: number;
  readonly diskMaxBytes: number | null;
  readonly totalNumFiles: number;
  readonly unavailable: boolean;
  readonly ssdCacheDir: string | null;
  readonly activeRequests: number;
  readonly waitingRequests: number;
}

export type OmlxSsdCacheErrorKind =
  | "invalid_endpoint"
  | "unauthorized"
  | "busy"
  | "unsupported"
  | "unreachable"
  | "server_error";

export type OmlxSsdCacheStatsResult =
  | { readonly ok: true; readonly stats: OmlxSsdCacheStats }
  | {
      readonly ok: false;
      readonly kind: OmlxSsdCacheErrorKind;
      readonly status?: number;
      readonly detail?: string;
    };

export type OmlxSsdCacheClearResult =
  | {
      readonly ok: true;
      readonly totalDeleted: number | null;
      readonly distributedRanks: number | null;
    }
  | {
      readonly ok: false;
      readonly kind: OmlxSsdCacheErrorKind;
      readonly status?: number;
      readonly detail?: string;
    };

export interface OmlxSsdCacheDependencies {
  readonly invokeImpl?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  readonly fetchImpl?: typeof fetch;
  readonly useTauri?: boolean;
  readonly signal?: AbortSignal;
}

interface ProxyDetailedResponseLike {
  readonly status: number;
  readonly ok?: boolean;
  readonly body: string;
}

const STATS_TIMEOUT_SECS = 5;
const CLEAR_TIMEOUT_SECS = 60;
const TRAILING_API_PATH_RE = /\/v1(?:\/(?:chat\/completions|completions|responses|messages|models))?$/i;

export function isOmlxLocalProvider(provider: string | undefined): boolean {
  return String(provider || "").trim().toLowerCase() === "omlx";
}

export function resolveOmlxServerBaseUrl(endpoint: string | undefined): string | null {
  const raw = String(endpoint || "").trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const pathname = parsed.pathname.replace(/\/+$/, "").replace(TRAILING_API_PATH_RE, "");
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

export function formatOmlxCacheBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const formatted = value >= 100 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, "");
  return `${formatted} ${units[unitIndex]}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function parseOmlxSsdCacheStats(payload: unknown): OmlxSsdCacheStats | null {
  const root = asRecord(payload);
  if (!root) return null;
  const runtimeCache = asRecord(root.runtime_cache);
  if (!runtimeCache) return null;

  const totalSizeBytes =
    asNonNegativeNumber(runtimeCache.total_size_bytes) ??
    asNonNegativeNumber(runtimeCache.ssd_cache_size_bytes);
  if (totalSizeBytes === null) return null;

  const rawMaxBytes =
    asNonNegativeNumber(runtimeCache.disk_max_bytes) ??
    asNonNegativeNumber(runtimeCache.ssd_cache_max_bytes);
  const diskMaxBytes = rawMaxBytes !== null && rawMaxBytes > 0 ? rawMaxBytes : null;

  const totalNumFiles =
    asNonNegativeNumber(runtimeCache.total_num_files) ??
    asNonNegativeNumber(runtimeCache.ssd_cache_files) ??
    0;

  const unavailable = runtimeCache.ssd_cache_unavailable === true;
  const ssdCacheDir =
    typeof runtimeCache.ssd_cache_dir === "string" && runtimeCache.ssd_cache_dir.trim()
      ? runtimeCache.ssd_cache_dir.trim()
      : null;

  const activeModels = asRecord(root.active_models);
  const activeRequests = asNonNegativeNumber(activeModels?.total_active_requests) ?? 0;
  const waitingRequests = asNonNegativeNumber(activeModels?.total_waiting_requests) ?? 0;

  return {
    totalSizeBytes,
    diskMaxBytes,
    totalNumFiles: Math.floor(totalNumFiles),
    unavailable,
    ssdCacheDir,
    activeRequests: Math.floor(activeRequests),
    waitingRequests: Math.floor(waitingRequests),
  };
}

function buildHeaders(apiKey: string | undefined, isPost: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (isPost) {
    headers["Content-Type"] = "application/json";
  }
  const trimmedKey = String(apiKey || "").trim();
  if (trimmedKey) {
    headers.Authorization = `Bearer ${trimmedKey}`;
  }
  return headers;
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { name?: unknown }).name === "AbortError";
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "Unknown error");
}

function extractErrorDetail(body: string): string | undefined {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = asRecord(JSON.parse(trimmed));
    if (parsed) {
      if (typeof parsed.detail === "string" && parsed.detail.trim()) {
        return parsed.detail.trim();
      }
      const nestedError = asRecord(parsed.error);
      if (typeof nestedError?.message === "string" && nestedError.message.trim()) {
        return nestedError.message.trim();
      }
      if (typeof parsed.message === "string" && parsed.message.trim()) {
        return parsed.message.trim();
      }
    }
  } catch {
    // Plain text response fallback below.
  }
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) return undefined;
  return trimmed.slice(0, 200);
}

function classifyHttpError(status: number, detail?: string): OmlxSsdCacheErrorKind {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 409 || /busy|active request/i.test(detail || "")) return "busy";
  if (status === 404 || status === 405 || status === 501) return "unsupported";
  return "server_error";
}

function hasTauriRuntime(): boolean {
  if (isTauri()) return true;
  if (typeof window === "undefined") return false;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__;
  return typeof internals?.invoke === "function";
}

async function requestDetailed(
  input: {
    readonly url: string;
    readonly method: "GET" | "POST";
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly timeoutSecs: number;
  },
  deps: OmlxSsdCacheDependencies,
): Promise<ProxyDetailedResponseLike> {
  const shouldUseTauri = deps.useTauri ?? hasTauriRuntime();
  if (shouldUseTauri) {
    const invokeFn = deps.invokeImpl ?? invoke;
    const response = await invokeFn<ProxyDetailedResponseLike | null>("proxy_request_detailed", {
      url: input.url,
      method: input.method,
      headers: input.headers,
      body: input.body ?? null,
      timeoutSecs: input.timeoutSecs,
    });
    if (!response || typeof response !== "object" || typeof response.status !== "number" || typeof response.body !== "string") {
      throw new Error("Invalid proxy response");
    }
    return response;
  }

  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  deps.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), input.timeoutSecs * 1000);
  try {
    const response = await fetchImpl(input.url, {
      method: input.method,
      headers: input.headers,
      ...(input.body !== undefined ? { body: input.body } : {}),
      signal: controller.signal,
    });
    const body = await response.text();
    return {
      status: response.status,
      ok: response.ok,
      body,
    };
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export async function fetchOmlxSsdCacheStats(
  target: OmlxSsdCacheTarget,
  deps: OmlxSsdCacheDependencies = {},
): Promise<OmlxSsdCacheStatsResult> {
  const baseUrl = resolveOmlxServerBaseUrl(target.endpoint);
  if (!baseUrl) {
    return { ok: false, kind: "invalid_endpoint" };
  }

  let response: ProxyDetailedResponseLike;
  try {
    response = await requestDetailed(
      {
        url: `${baseUrl}/admin/api/stats?scope=session`,
        method: "GET",
        headers: buildHeaders(target.apiKey, false),
        timeoutSecs: STATS_TIMEOUT_SECS,
      },
      deps,
    );
  } catch (error) {
    if (deps.signal?.aborted || isAbortError(error)) {
      return { ok: false, kind: "unreachable", detail: "aborted" };
    }
    return { ok: false, kind: "unreachable", detail: errorMessage(error) };
  }

  if (response.status < 200 || response.status >= 300) {
    const detail = extractErrorDetail(response.body);
    return {
      ok: false,
      kind: classifyHttpError(response.status, detail),
      status: response.status,
      ...(detail ? { detail } : {}),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    return { ok: false, kind: "unsupported", status: response.status };
  }

  const stats = parseOmlxSsdCacheStats(parsed);
  if (!stats) {
    return { ok: false, kind: "unsupported", status: response.status };
  }
  return { ok: true, stats };
}

export async function clearOmlxSsdCache(
  target: OmlxSsdCacheTarget,
  deps: OmlxSsdCacheDependencies = {},
): Promise<OmlxSsdCacheClearResult> {
  const baseUrl = resolveOmlxServerBaseUrl(target.endpoint);
  if (!baseUrl) {
    return { ok: false, kind: "invalid_endpoint" };
  }

  let response: ProxyDetailedResponseLike;
  try {
    response = await requestDetailed(
      {
        url: `${baseUrl}/admin/api/ssd-cache/clear`,
        method: "POST",
        headers: buildHeaders(target.apiKey, true),
        body: "{}",
        timeoutSecs: CLEAR_TIMEOUT_SECS,
      },
      deps,
    );
  } catch (error) {
    if (deps.signal?.aborted || isAbortError(error)) {
      return { ok: false, kind: "unreachable", detail: "aborted" };
    }
    return { ok: false, kind: "unreachable", detail: errorMessage(error) };
  }

  if (response.status < 200 || response.status >= 300) {
    const detail = extractErrorDetail(response.body);
    return {
      ok: false,
      kind: classifyHttpError(response.status, detail),
      status: response.status,
      ...(detail ? { detail } : {}),
    };
  }

  const trimmed = response.body.trim();
  if (!trimmed && response.status === 204) {
    return { ok: true, totalDeleted: null, distributedRanks: null };
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = asRecord(JSON.parse(trimmed));
  } catch {
    return { ok: false, kind: "unsupported", status: response.status };
  }
  if (!parsed) return { ok: false, kind: "unsupported", status: response.status };

  if (parsed.success === false || parsed.error || (typeof parsed.status === "string" && parsed.status.toLowerCase() !== "ok")) {
    const detail = extractErrorDetail(trimmed) || String(parsed.status ?? "");
    return {
      ok: false,
      kind: classifyHttpError(response.status, detail),
      status: response.status,
      detail,
    };
  }

  const totalDeleted = asNonNegativeNumber(parsed.total_deleted);
  if (totalDeleted === null && parsed.success !== true && String(parsed.status).toLowerCase() !== "ok") {
    return { ok: false, kind: "unsupported", status: response.status };
  }
  return {
    ok: true,
    totalDeleted,
    distributedRanks: asNonNegativeNumber(parsed.distributed_ranks),
  };
}
