import { isExplicitContextWindowError } from "./contextWindow";

export const PROVIDER_REQUEST_REJECTED = "provider_request_rejected";
export const PROVIDER_REQUEST_TRANSIENT = "provider_request_transient";

interface HttpFailure {
  readonly status: number;
  readonly body: string;
  readonly retryAfterMs?: number;
}

export interface ProviderRequestFailure {
  readonly kind: "rejected" | "transient";
  readonly status?: number;
  readonly code?: string;
  readonly retryAfterMs?: number;
}

const LEGACY_HTTP_STATUS = /^HTTP\s+(\d{3})(?:\s+[^:\r\n]+)?\s*:\s*/i;
const TRANSIENT_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);
const TERMINAL_RATE_LIMIT_CODES = new Set(["insufficient_quota", "billing_hard_limit_reached", "insufficient_balance"]);

function parseRetryAfter(value: string | null | undefined): number | undefined {
  const header = value?.trim();
  if (!header) return undefined;
  const milliseconds = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isSafeInteger(milliseconds) ? Math.max(0, milliseconds) : undefined;
}

export function createProviderHttpError(
  status: number,
  statusText: string,
  body: string,
  retryAfter?: string | null,
): Error {
  const detail = body.trim();
  const prefix = detail.match(LEGACY_HTTP_STATUS);
  const matchesStatus = Boolean(prefix && Number(prefix[1]) === status);
  const requestBody = matchesStatus && prefix ? detail.slice(prefix[0].length) : detail;
  const message = matchesStatus ? detail : `HTTP ${status}: ${(detail || statusText || "Request failed").slice(0, 500)}`;
  return Object.assign(new Error(message), {
    httpFailure: { status, body: requestBody, retryAfterMs: parseRetryAfter(retryAfter) } satisfies HttpFailure,
  });
}

function httpFailureCode(body: string): string | undefined {
  try {
    const payload = JSON.parse(body);
    const error = payload?.error ?? payload;
    return [error?.code, error?.type, error?.status].find((value): value is string => typeof value === "string" && !!value);
  } catch {
    return undefined;
  }
}

/** Only a prompt rejection can justify another send. In particular the
 * status of a rate limit or upstream failure outranks incidental body text. */
export function explicitProviderInputOverflow(error: unknown): string | null {
  const response = (error as { httpFailure?: HttpFailure } | null)?.httpFailure;
  const message = error instanceof Error ? error.message : String(error ?? "");
  const prefix = message.match(LEGACY_HTTP_STATUS);
  const status = response?.status ?? (prefix ? Number(prefix[1]) : null);
  if (status === null ? !/^CONTEXT_LENGTH_EXCEEDED:/i.test(message) : ![400, 413, 422].includes(status)) return null;
  const body = response?.body ?? message.slice(prefix?.[0].length ?? 0);
  return isExplicitContextWindowError(body) ? body : null;
}

export function classifyProviderRequestFailure(error: unknown): ProviderRequestFailure | null {
  const causes = error && typeof error === "object" ? error as {
    readonly httpFailure?: HttpFailure;
    readonly code?: unknown;
    readonly cause?: { readonly code?: unknown };
  } : null;
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (explicitProviderInputOverflow(error) !== null) return null;
  const legacyStatus = message.match(LEGACY_HTTP_STATUS);
  const legacyRetryAfter = message.match(/\r?\nRetry-After:[ \t]*([^\r\n]+)$/i);
  const http = causes?.httpFailure ?? (legacyStatus
    ? {
        status: Number(legacyStatus[1]),
        body: message.slice(legacyStatus[0].length, legacyRetryAfter?.index),
        retryAfterMs: parseRetryAfter(legacyRetryAfter?.[1]),
      }
    : null);
  if (http) {
    const code = httpFailureCode(http.body);
    if (TRANSIENT_HTTP_STATUS.has(http.status) && !(code && TERMINAL_RATE_LIMIT_CODES.has(code))) {
      return { kind: "transient", status: http.status, code, retryAfterMs: http.retryAfterMs };
    }
    if ((http.status >= 400 && http.status < 500) || http.status === 501 || http.status === 505) {
      return { kind: "rejected", status: http.status, code };
    }
    return null;
  }
  const code = causes?.cause?.code ?? causes?.code;
  const connectionFailed = typeof code === "string" && /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EAI_AGAIN|UND_ERR_(?:CONNECT_TIMEOUT|SOCKET))$/.test(code);
  const transientNetworkMessage = /connection reset|connection refused|broken pipe|failed to fetch|networkerror when attempting to fetch resource|^load failed$|MODEL_NETWORK_TRANSIENT:|HTTP_RESPONSE_TIMEOUT:|STREAM_FIRST_CHUNK_TIMEOUT:/i.test(message);
  if (connectionFailed || transientNetworkMessage) {
    return { kind: "transient" };
  }
  return null;
}

export function providerRetryDelayMs(occurrence: number, retryAfterMs = 0): number {
  const backoff = Math.min(30_000, 500 * 2 ** Math.max(0, occurrence - 1));
  return Math.max(retryAfterMs, Math.round(backoff * (0.75 + Math.random() * 0.25)));
}

export async function waitForProviderRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
