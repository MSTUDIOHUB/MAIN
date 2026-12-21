export const WEB_SEARCH_PROVIDERS = ["yahoo", "quark", "duckduckgo", "bing", "baidu"] as const;
export const BUILTIN_WEB_SEARCH_ENGINES = WEB_SEARCH_PROVIDERS;
export type BuiltinWebSearchEngine = typeof WEB_SEARCH_PROVIDERS[number];

export const AGGREGATE_WEB_SEARCH_PROVIDERS = ["aggregate", "aggregate_custom"] as const;
export type AggregateWebSearchProvider = typeof AGGREGATE_WEB_SEARCH_PROVIDERS[number];

export const EXTERNAL_WEB_SEARCH_PROVIDERS = ["brave", "searxng"] as const;
export type ExternalWebSearchProvider = typeof EXTERNAL_WEB_SEARCH_PROVIDERS[number];

export const ALL_WEB_SEARCH_PROVIDERS = [
  ...WEB_SEARCH_PROVIDERS,
  ...AGGREGATE_WEB_SEARCH_PROVIDERS,
  ...EXTERNAL_WEB_SEARCH_PROVIDERS,
] as const;
export type WebSearchProvider = typeof ALL_WEB_SEARCH_PROVIDERS[number];

export const DEFAULT_WEB_SEARCH_PROVIDER: BuiltinWebSearchEngine = "yahoo";
export const DEFAULT_BUILTIN_AGGREGATE_ENGINES: readonly BuiltinWebSearchEngine[] = Object.freeze([
  "yahoo",
  "duckduckgo",
  "bing",
]);
export const DEFAULT_WEB_SEARCH_MAX_RESULTS = 5;
export const MIN_WEB_SEARCH_MAX_RESULTS = 1;
export const MAX_WEB_SEARCH_RESULTS = 10;
export const LEGACY_MAX_WEB_SEARCH_RESULTS = 8;

/** Feature flags allowing each external adapter to be independently disabled. */
export const ENABLED_EXTERNAL_WEB_SEARCH_ADAPTERS: Readonly<Record<ExternalWebSearchProvider, boolean>> = Object.freeze({
  brave: true,
  searxng: true,
});

export type WebSearchAdapterDisableReason =
  | "missing_key"
  | "missing_endpoint"
  | "configuration_changed"
  | "empty_engines"
  | "adapter_disabled"
  | "invalid_policy";

export interface WebSearchAppConfig {
  readonly defaultProvider: WebSearchProvider;
  readonly customEngines: readonly BuiltinWebSearchEngine[];
  readonly maxResults: number;
}

export type WebSearchCredentialStorageMode =
  | "keychain"
  | "dpapi"
  | "restricted_file"
  | "memory_only"
  | "none";

export interface WebSearchServiceStatus {
  readonly braveConfigured: boolean;
  readonly braveBindingRevision: string | null;
  readonly braveStorageMode: WebSearchCredentialStorageMode;
  readonly searxngConfigured: boolean;
  readonly searxngBaseUrl: string;
  readonly searxngBindingRevision: string | null;
  readonly searxngScope: "public_https" | "explicit_local" | "none";
  readonly secureStorageAvailable: boolean;
  readonly loaded: boolean;
}

export type SessionWebSearchSelection =
  | { readonly mode: "follow_default" }
  | {
      readonly mode: "pinned";
      readonly provider: WebSearchProvider;
      readonly engines?: readonly BuiltinWebSearchEngine[];
      readonly bindingRevision?: string;
    };

export const FOLLOW_DEFAULT_WEB_SEARCH_SELECTION: SessionWebSearchSelection = Object.freeze({
  mode: "follow_default" as const,
});

/** Legacy Turn capability snapshot without version field (original 5 single-source engines). */
export interface LegacyNetworkReadPolicyV1 {
  readonly enabled: boolean;
  readonly provider: BuiltinWebSearchEngine;
}

/** Version 2 immutable Turn network read capability snapshot. */
export interface NetworkReadPolicyV2 {
  readonly version: 2;
  readonly enabled: boolean;
  readonly provider: WebSearchProvider;
  readonly engines?: readonly BuiltinWebSearchEngine[];
  readonly maxResults: number;
  readonly bindingRevision?: string;
}

/** Immutable Turn capability. Missing or invalid snapshots never grant network access. */
export type NetworkReadPolicy = LegacyNetworkReadPolicyV1 | NetworkReadPolicyV2;

const BUILTIN_ENGINE_SET: ReadonlySet<string> = new Set(BUILTIN_WEB_SEARCH_ENGINES);
const ALL_PROVIDER_SET: ReadonlySet<string> = new Set(ALL_WEB_SEARCH_PROVIDERS);
const EXTERNAL_PROVIDER_SET: ReadonlySet<string> = new Set(EXTERNAL_WEB_SEARCH_PROVIDERS);

const FORBIDDEN_V1_CONFLICT_KEYS = [
  "engines",
  "maxResults",
  "bindingRevision",
  "url",
  "endpoint",
  "baseUrl",
  "apiKey",
  "api_key",
  "token",
  "secret",
  "headers",
] as const;

const FORBIDDEN_V2_SECRET_KEYS = [
  "url",
  "endpoint",
  "baseUrl",
  "apiKey",
  "api_key",
  "token",
  "secret",
  "headers",
] as const;

const SENSITIVE_MODEL_ARG_KEYS = new Set([
  "engines",
  "endpoint",
  "baseUrl",
  "base_url",
  "url",
  "apiKey",
  "api_key",
  "token",
  "secret",
  "headers",
  "allowFallback",
  "allow_fallback",
  "bindingRevision",
  "binding_revision",
  "policy",
  "networkRead",
  "network_read",
  "searxngUrl",
  "searxng_url",
  "braveApiKey",
  "brave_api_key",
  "requestId",
  "request_id",
]);

export function isBuiltinWebSearchEngine(value: unknown): value is BuiltinWebSearchEngine {
  return typeof value === "string" && BUILTIN_ENGINE_SET.has(value);
}

export function isWebSearchProvider(value: unknown): value is WebSearchProvider {
  return typeof value === "string" && ALL_PROVIDER_SET.has(value);
}

export function isAggregateWebSearchProvider(value: unknown): value is AggregateWebSearchProvider {
  return value === "aggregate" || value === "aggregate_custom";
}

export function isExternalWebSearchProvider(value: unknown): value is ExternalWebSearchProvider {
  return typeof value === "string" && EXTERNAL_PROVIDER_SET.has(value);
}

export function isValidWebSearchMaxResults(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= MIN_WEB_SEARCH_MAX_RESULTS &&
    value <= MAX_WEB_SEARCH_RESULTS
  );
}

function normalizePositiveInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    return null;
  }
  return value;
}

function normalizeUniqueBuiltinEngines(value: unknown): readonly BuiltinWebSearchEngine[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<BuiltinWebSearchEngine>();
  const engines: BuiltinWebSearchEngine[] = [];
  for (const item of value) {
    if (!isBuiltinWebSearchEngine(item)) return null;
    if (seen.has(item)) return null;
    seen.add(item);
    engines.push(item);
  }
  return engines.length > 0 ? Object.freeze(engines) : null;
}

function normalizeAllowlistedCustomEngines(value: unknown): BuiltinWebSearchEngine[] {
  if (!Array.isArray(value)) return [...DEFAULT_BUILTIN_AGGREGATE_ENGINES];
  const seen = new Set<BuiltinWebSearchEngine>();
  const engines: BuiltinWebSearchEngine[] = [];
  for (const item of value) {
    if (!isBuiltinWebSearchEngine(item) || seen.has(item)) continue;
    seen.add(item);
    engines.push(item);
  }
  return engines.length > 0 ? engines : [...DEFAULT_BUILTIN_AGGREGATE_ENGINES];
}

function normalizeBindingRevision(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 160 || /\s/.test(trimmed)) return null;
  return trimmed;
}

export function normalizeWebSearchProvider(value: unknown): BuiltinWebSearchEngine {
  return isBuiltinWebSearchEngine(value) ? value : DEFAULT_WEB_SEARCH_PROVIDER;
}

export function createDefaultWebSearchAppConfig(): WebSearchAppConfig {
  return {
    defaultProvider: DEFAULT_WEB_SEARCH_PROVIDER,
    customEngines: [...DEFAULT_BUILTIN_AGGREGATE_ENGINES],
    maxResults: DEFAULT_WEB_SEARCH_MAX_RESULTS,
  };
}

/** Allowlist-only normalizer for persisted app preferences. Never spreads unknown fields. */
export function normalizeWebSearchAppConfig(
  raw: unknown,
  fallback: WebSearchAppConfig = createDefaultWebSearchAppConfig(),
): WebSearchAppConfig {
  const safeFallback: WebSearchAppConfig = {
    defaultProvider: isWebSearchProvider(fallback?.defaultProvider)
      ? fallback.defaultProvider
      : DEFAULT_WEB_SEARCH_PROVIDER,
    customEngines: normalizeAllowlistedCustomEngines(fallback?.customEngines),
    maxResults: isValidWebSearchMaxResults(fallback?.maxResults)
      ? fallback.maxResults
      : DEFAULT_WEB_SEARCH_MAX_RESULTS,
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return safeFallback;
  }
  const record = raw as Record<string, unknown>;
  const defaultProvider = isWebSearchProvider(record.defaultProvider)
    ? record.defaultProvider
    : safeFallback.defaultProvider;
  const customEngines = Object.prototype.hasOwnProperty.call(record, "customEngines")
    ? (Array.isArray(record.customEngines)
        ? normalizeAllowlistedCustomEngines(record.customEngines)
        : safeFallback.customEngines)
    : safeFallback.customEngines;
  const maxResults = isValidWebSearchMaxResults(record.maxResults)
    ? record.maxResults
    : safeFallback.maxResults;
  return {
    defaultProvider,
    customEngines,
    maxResults,
  };
}

export function createDefaultWebSearchServiceStatus(): WebSearchServiceStatus {
  return {
    braveConfigured: false,
    braveBindingRevision: null,
    braveStorageMode: "none",
    searxngConfigured: false,
    searxngBaseUrl: "",
    searxngBindingRevision: null,
    searxngScope: "none",
    secureStorageAvailable: false,
    loaded: false,
  };
}

export function createDisabledNetworkReadPolicy(
  maxResults: number = DEFAULT_WEB_SEARCH_MAX_RESULTS,
): NetworkReadPolicyV2 {
  const safeMax = isValidWebSearchMaxResults(maxResults) ? maxResults : DEFAULT_WEB_SEARCH_MAX_RESULTS;
  return Object.freeze({
    version: 2 as const,
    enabled: false,
    provider: DEFAULT_WEB_SEARCH_PROVIDER,
    engines: Object.freeze([DEFAULT_WEB_SEARCH_PROVIDER]),
    maxResults: safeMax,
  });
}

export function normalizeSessionWebSearchSelection(
  value: unknown,
  legacyProvider?: unknown,
): SessionWebSearchSelection {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.mode === "follow_default") {
      return FOLLOW_DEFAULT_WEB_SEARCH_SELECTION;
    }
    if (record.mode === "pinned" && isWebSearchProvider(record.provider)) {
      const provider = record.provider;
      if (isBuiltinWebSearchEngine(provider)) {
        return Object.freeze({
          mode: "pinned" as const,
          provider,
          engines: Object.freeze([provider]),
        });
      }
      if (isAggregateWebSearchProvider(provider)) {
        const engines = normalizeUniqueBuiltinEngines(record.engines);
        if (engines) {
          return Object.freeze({
            mode: "pinned" as const,
            provider,
            engines,
          });
        }
        return FOLLOW_DEFAULT_WEB_SEARCH_SELECTION;
      }
      if (isExternalWebSearchProvider(provider)) {
        const bindingRevision = normalizeBindingRevision(record.bindingRevision);
        if (bindingRevision) {
          return Object.freeze({
            mode: "pinned" as const,
            provider,
            bindingRevision,
          });
        }
        return Object.freeze({
          mode: "pinned" as const,
          provider,
        });
      }
    }
  }
  if (isBuiltinWebSearchEngine(legacyProvider)) {
    return Object.freeze({
      mode: "pinned" as const,
      provider: legacyProvider,
      engines: Object.freeze([legacyProvider]),
    });
  }
  return FOLLOW_DEFAULT_WEB_SEARCH_SELECTION;
}

export function isLegacyNetworkReadPolicy(policy: NetworkReadPolicy): policy is LegacyNetworkReadPolicyV1 {
  return !("version" in policy);
}

/**
 * Normalize a persisted or runtime NetworkReadPolicy snapshot.
 * - Legacy v1 snapshots (no `version`, original 5 single-source providers, no conflicting v2 keys)
 *   are preserved as-is without rewriting history.
 * - v2 snapshots are strictly validated and deep-frozen.
 * - Missing, unknown-version, unknown-provider, or malformed snapshots always fail closed (`enabled: false`).
 */
export function normalizeNetworkRead(value: unknown): NetworkReadPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return createDisabledNetworkReadPolicy();
  }
  const candidate = value as Record<string, unknown>;
  const hasVersion = Object.prototype.hasOwnProperty.call(candidate, "version") && candidate.version !== undefined;

  if (!hasVersion) {
    const hasConflict = FORBIDDEN_V1_CONFLICT_KEYS.some((key) =>
      Object.prototype.hasOwnProperty.call(candidate, key) && candidate[key] !== undefined,
    );
    if (!hasConflict && isBuiltinWebSearchEngine(candidate.provider)) {
      return Object.freeze({
        enabled: candidate.enabled === true,
        provider: candidate.provider,
      });
    }
    return createDisabledNetworkReadPolicy();
  }

  if (candidate.version !== 2) {
    return createDisabledNetworkReadPolicy();
  }

  for (const key of FORBIDDEN_V2_SECRET_KEYS) {
    if (Object.prototype.hasOwnProperty.call(candidate, key) && candidate[key] !== undefined) {
      return createDisabledNetworkReadPolicy();
    }
  }

  if (!isWebSearchProvider(candidate.provider)) {
    return createDisabledNetworkReadPolicy();
  }
  if (!isValidWebSearchMaxResults(candidate.maxResults)) {
    return createDisabledNetworkReadPolicy();
  }

  const provider = candidate.provider;
  const maxResults = candidate.maxResults;
  const enabled = candidate.enabled === true;

  if (isBuiltinWebSearchEngine(provider)) {
    if (candidate.bindingRevision !== undefined) {
      return createDisabledNetworkReadPolicy(maxResults);
    }
    const engines = normalizeUniqueBuiltinEngines(candidate.engines);
    if (!engines || engines.length !== 1 || engines[0] !== provider) {
      return createDisabledNetworkReadPolicy(maxResults);
    }
    return Object.freeze({
      version: 2 as const,
      enabled,
      provider,
      engines,
      maxResults,
    });
  }

  if (isAggregateWebSearchProvider(provider)) {
    if (candidate.bindingRevision !== undefined) {
      return createDisabledNetworkReadPolicy(maxResults);
    }
    const engines = normalizeUniqueBuiltinEngines(candidate.engines);
    if (!engines) {
      return createDisabledNetworkReadPolicy(maxResults);
    }
    return Object.freeze({
      version: 2 as const,
      enabled,
      provider,
      engines,
      maxResults,
    });
  }

  // External API providers (brave / searxng)
  if (candidate.engines !== undefined && (!Array.isArray(candidate.engines) || candidate.engines.length > 0)) {
    return createDisabledNetworkReadPolicy(maxResults);
  }
  const bindingRevision = normalizeBindingRevision(candidate.bindingRevision);
  if (!bindingRevision) {
    return Object.freeze({
      version: 2 as const,
      enabled: false,
      provider,
      maxResults,
    });
  }
  return Object.freeze({
    version: 2 as const,
    enabled,
    provider,
    maxResults,
    bindingRevision,
  });
}

export interface SessionWebSearchPreview {
  readonly mode: "follow_default" | "pinned";
  readonly provider: WebSearchProvider;
  readonly engines: readonly BuiltinWebSearchEngine[];
  readonly maxResults: number;
  readonly bindingRevision?: string;
  readonly valid: boolean;
  readonly reason?: WebSearchAdapterDisableReason;
}

export interface ResolveSessionWebSearchInput {
  readonly webSearchSelection?: SessionWebSearchSelection | unknown;
  readonly webSearchProvider?: unknown;
  readonly webSearchConfig?: Partial<WebSearchAppConfig> | null;
  readonly config?: { readonly webSearch?: Partial<WebSearchAppConfig> | null } | null;
  readonly webSearchServiceStatus?: Partial<WebSearchServiceStatus> | null;
  readonly enabledAdapters?: Readonly<Record<ExternalWebSearchProvider, boolean>>;
}

export function resolveSessionWebSearchPreview(
  input: ResolveSessionWebSearchInput,
): SessionWebSearchPreview {
  const appConfig = normalizeWebSearchAppConfig(input.webSearchConfig ?? input.config?.webSearch);
  const serviceStatus = input.webSearchServiceStatus ?? createDefaultWebSearchServiceStatus();
  const enabledAdapters = input.enabledAdapters ?? ENABLED_EXTERNAL_WEB_SEARCH_ADAPTERS;
  const selection = normalizeSessionWebSearchSelection(
    input.webSearchSelection,
    input.webSearchSelection === undefined ? input.webSearchProvider : undefined,
  );
  const maxResults = appConfig.maxResults;

  const evaluateExternal = (
    provider: ExternalWebSearchProvider,
    mode: "follow_default" | "pinned",
    pinnedRevision?: string,
  ): SessionWebSearchPreview => {
    if (!enabledAdapters[provider]) {
      return Object.freeze({
        mode,
        provider,
        engines: Object.freeze([]),
        maxResults,
        ...(pinnedRevision ? { bindingRevision: pinnedRevision } : {}),
        valid: false,
        reason: "adapter_disabled" as const,
      });
    }
    const configured = provider === "brave"
      ? serviceStatus.braveConfigured === true
      : serviceStatus.searxngConfigured === true;
    const currentRevision = provider === "brave"
      ? normalizeBindingRevision(serviceStatus.braveBindingRevision)
      : normalizeBindingRevision(serviceStatus.searxngBindingRevision);
    if (!configured || !currentRevision) {
      return Object.freeze({
        mode,
        provider,
        engines: Object.freeze([]),
        maxResults,
        ...(pinnedRevision ? { bindingRevision: pinnedRevision } : {}),
        valid: false,
        reason: provider === "brave" ? "missing_key" as const : "missing_endpoint" as const,
      });
    }
    if (mode === "pinned" && (!pinnedRevision || pinnedRevision !== currentRevision)) {
      return Object.freeze({
        mode,
        provider,
        engines: Object.freeze([]),
        maxResults,
        ...(pinnedRevision ? { bindingRevision: pinnedRevision } : {}),
        valid: false,
        reason: "configuration_changed" as const,
      });
    }
    return Object.freeze({
      mode,
      provider,
      engines: Object.freeze([]),
      maxResults,
      bindingRevision: currentRevision,
      valid: true,
    });
  };

  if (selection.mode === "follow_default") {
    const provider = appConfig.defaultProvider;
    if (isBuiltinWebSearchEngine(provider)) {
      return Object.freeze({
        mode: "follow_default",
        provider,
        engines: Object.freeze([provider]),
        maxResults,
        valid: true,
      });
    }
    if (provider === "aggregate") {
      return Object.freeze({
        mode: "follow_default",
        provider,
        engines: Object.freeze([...DEFAULT_BUILTIN_AGGREGATE_ENGINES]),
        maxResults,
        valid: true,
      });
    }
    if (provider === "aggregate_custom") {
      const engines = normalizeUniqueBuiltinEngines(appConfig.customEngines);
      if (!engines) {
        return Object.freeze({
          mode: "follow_default",
          provider,
          engines: Object.freeze([]),
          maxResults,
          valid: false,
          reason: "empty_engines",
        });
      }
      return Object.freeze({
        mode: "follow_default",
        provider,
        engines,
        maxResults,
        valid: true,
      });
    }
    return evaluateExternal(provider, "follow_default");
  }

  const provider = selection.provider;
  if (isBuiltinWebSearchEngine(provider)) {
    return Object.freeze({
      mode: "pinned",
      provider,
      engines: Object.freeze([provider]),
      maxResults,
      valid: true,
    });
  }
  if (isAggregateWebSearchProvider(provider)) {
    const engines = normalizeUniqueBuiltinEngines(selection.engines);
    if (!engines) {
      return Object.freeze({
        mode: "pinned",
        provider,
        engines: Object.freeze([]),
        maxResults,
        valid: false,
        reason: "empty_engines",
      });
    }
    return Object.freeze({
      mode: "pinned",
      provider,
      engines,
      maxResults,
      valid: true,
    });
  }
  return evaluateExternal(provider, "pinned", selection.bindingRevision);
}

export interface CaptureNetworkReadState extends ResolveSessionWebSearchInput {
  readonly webSearchEnabled?: unknown;
}

export function captureNetworkReadFromState(
  state: CaptureNetworkReadState,
  overrides?: {
    readonly enabledOverride?: boolean;
    readonly networkReadOverride?: NetworkReadPolicy | null;
  },
): NetworkReadPolicy {
  if (overrides?.networkReadOverride !== undefined) {
    return normalizeNetworkRead(overrides.networkReadOverride);
  }
  const enabled = overrides?.enabledOverride !== undefined
    ? overrides.enabledOverride === true
    : state.webSearchEnabled === true;
  const preview = resolveSessionWebSearchPreview(state);
  if (!preview.valid) {
    return Object.freeze({
      version: 2 as const,
      enabled: false,
      provider: preview.provider,
      ...(isExternalWebSearchProvider(preview.provider)
        ? (preview.bindingRevision ? { bindingRevision: preview.bindingRevision } : {})
        : { engines: preview.engines.length > 0 ? Object.freeze([...preview.engines]) : Object.freeze([DEFAULT_WEB_SEARCH_PROVIDER]) }),
      maxResults: preview.maxResults,
    });
  }
  if (isExternalWebSearchProvider(preview.provider)) {
    return Object.freeze({
      version: 2 as const,
      enabled,
      provider: preview.provider,
      maxResults: preview.maxResults,
      bindingRevision: preview.bindingRevision!,
    });
  }
  return Object.freeze({
    version: 2 as const,
    enabled,
    provider: preview.provider,
    engines: Object.freeze([...preview.engines]),
    maxResults: preview.maxResults,
  });
}

export function captureNetworkRead(state: CaptureNetworkReadState): NetworkReadPolicy {
  return captureNetworkReadFromState(state);
}

export function resolveEffectiveWebSearchMaxResults(
  policy: NetworkReadPolicy,
  modelRequested?: unknown,
): number {
  const requested = normalizePositiveInteger(modelRequested);
  if (isLegacyNetworkReadPolicy(policy)) {
    return Math.min(requested ?? DEFAULT_WEB_SEARCH_MAX_RESULTS, LEGACY_MAX_WEB_SEARCH_RESULTS);
  }
  const snapshotLimit = isValidWebSearchMaxResults(policy.maxResults)
    ? policy.maxResults
    : DEFAULT_WEB_SEARCH_MAX_RESULTS;
  return Math.min(requested ?? snapshotLimit, snapshotLimit, MAX_WEB_SEARCH_RESULTS);
}

/**
 * Strip forged or sensitive keys from model-supplied `web_search` arguments
 * while keeping legacy valid `provider` strings in call history.
 */
export function sanitizeWebSearchModelArguments(
  args: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (SENSITIVE_MODEL_ARG_KEYS.has(key)) continue;
    if (key === "provider") {
      if (isBuiltinWebSearchEngine(value)) {
        sanitized.provider = value;
      }
      continue;
    }
    if (key === "max_results" || key === "maxResults") {
      const n = normalizePositiveInteger(value);
      if (n !== null) {
        sanitized[key] = n;
      }
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

export function formatWebSearchProviderName(
  provider: WebSearchProvider | string,
  language: "zh" | "en" = "zh",
): string {
  switch (provider) {
    case "yahoo": return "Yahoo";
    case "quark": return language === "en" ? "Quark" : "夸克";
    case "duckduckgo": return "DuckDuckGo";
    case "bing": return "Bing";
    case "baidu": return language === "en" ? "Baidu" : "百度";
    case "aggregate": return language === "en" ? "Built-in Aggregate" : "内置聚合";
    case "aggregate_custom": return language === "en" ? "Custom Aggregate" : "自定义聚合";
    case "brave": return "Brave Search";
    case "searxng": return "SearXNG";
    default: return String(provider || "");
  }
}

/** Safe, secret-free description derived strictly from the frozen Turn snapshot. */
export function describeNetworkReadForPrompt(policy: NetworkReadPolicy): string {
  const limit = isLegacyNetworkReadPolicy(policy)
    ? LEGACY_MAX_WEB_SEARCH_RESULTS
    : policy.maxResults;
  if (isAggregateWebSearchProvider(policy.provider) && !isLegacyNetworkReadPolicy(policy) && policy.engines?.length) {
    const label = policy.provider === "aggregate" ? "Built-in aggregate" : "Custom aggregate";
    return `${label} (${policy.engines.join(", ")}), max ${limit} deduplicated results`;
  }
  if (policy.provider === "brave") {
    return `Brave Search API, max ${limit} results`;
  }
  if (policy.provider === "searxng") {
    return `SearXNG instance, max ${limit} results`;
  }
  if (isLegacyNetworkReadPolicy(policy)) {
    return `${policy.provider}, max ${limit} results`;
  }
  return `${policy.provider}, max ${limit} results`;
}

export function isNetworkReadPolicyV2(policy: NetworkReadPolicy): policy is NetworkReadPolicyV2 {
  return "version" in policy && policy.version === 2;
}

export type SearxngBaseUrlValidationResult =
  | {
      readonly ok: true;
      readonly baseUrl: string;
      readonly searchUrlBase: string;
      readonly scope: "explicit_local" | "public_https";
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly errorEn: string;
    };

function parseIpv4Octets(hostname: string): readonly [number, number, number, number] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isForbiddenSearxngHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "0.0.0.0" || host === "::" || host === "metadata.google.internal") return true;
  const v4 = parseIpv4Octets(host);
  if (v4) {
    if (v4[0] === 0) return true;
    if (v4[0] === 169 && v4[1] === 254) return true;
    if (v4[0] >= 224) return true;
  }
  if (host.includes(":")) {
    if (/^fe[89ab][0-9a-f]?:/i.test(host)) return true;
    if (host.startsWith("ff")) return true;
  }
  return false;
}

function isExplicitLocalSearxngHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host === "::1") return true;
  if (host.includes(":") && /^f[cd][0-9a-f]{2}:/i.test(host)) return true;
  const v4 = parseIpv4Octets(host);
  if (v4) {
    if (v4[0] === 127) return true;
    if (v4[0] === 10) return true;
    if (v4[0] === 172 && v4[1] >= 16 && v4[1] <= 31) return true;
    if (v4[0] === 192 && v4[1] === 168) return true;
  }
  return false;
}

/** Local client validation mirroring Rust `normalize_searxng_base_url`. */
export function validateSearxngBaseUrlInput(raw: string): SearxngBaseUrlValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "请填写 SearXNG 实例基础地址。",
      errorEn: "SearXNG instance URL is required.",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: "SearXNG 实例地址格式无效。",
      errorEn: "SearXNG instance URL is invalid.",
    };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: "SearXNG 实例地址仅支持 http 或 https。",
      errorEn: "SearXNG instance URL must use http or https.",
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: "SearXNG 实例地址不能包含内嵌账号或密码。",
      errorEn: "SearXNG instance URL must not contain embedded credentials.",
    };
  }
  if (parsed.search || trimmed.includes("?")) {
    return {
      ok: false,
      error: "SearXNG 实例地址不能包含查询参数（?）。",
      errorEn: "SearXNG instance URL must not contain a query string.",
    };
  }
  if (parsed.hash || trimmed.includes("#")) {
    return {
      ok: false,
      error: "SearXNG 实例地址不能包含锚点片段（#）。",
      errorEn: "SearXNG instance URL must not contain a fragment.",
    };
  }
  if (!parsed.hostname) {
    return {
      ok: false,
      error: "SearXNG 实例地址必须包含主机名。",
      errorEn: "SearXNG instance URL must include a host.",
    };
  }
  if (isForbiddenSearxngHost(parsed.hostname)) {
    return {
      ok: false,
      error: "拒绝使用未指定地址、链路本地或元数据地址。",
      errorEn: "Unspecified, link-local, multicast, or metadata addresses are forbidden.",
    };
  }
  const isExplicitLocal = isExplicitLocalSearxngHost(parsed.hostname);
  if (!isExplicitLocal && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: "公网 SearXNG 实例必须使用 HTTPS（HTTP 仅限本机或局域网）。",
      errorEn: "Public SearXNG instances must use HTTPS (HTTP is limited to localhost/LAN).",
    };
  }
  let path = parsed.pathname.replace(/\/+$/, "");
  if (path === "/") path = "";
  let basePath: string;
  let searchPath: string;
  if (path === "/search" || path.endsWith("/search")) {
    basePath = path.slice(0, -"/search".length);
    searchPath = path;
  } else {
    basePath = path;
    searchPath = `${path}/search`;
  }
  const defaultPort = (parsed.protocol === "http:" && parsed.port === "80")
    || (parsed.protocol === "https:" && parsed.port === "443");
  const origin = `${parsed.protocol}//${parsed.hostname}${parsed.port && !defaultPort ? `:${parsed.port}` : ""}`;
  return {
    ok: true,
    baseUrl: `${origin}${basePath}`,
    searchUrlBase: `${origin}${searchPath}`,
    scope: isExplicitLocal ? "explicit_local" : "public_https",
  };
}
