import { useEffect, useMemo, useRef, useState } from "react";
import {
  saveWebSearchServiceConfig,
  testWebSearch,
  type WebSearchAttempt,
  type WebSearchTestResponse,
} from "../lib/ipc";
import {
  BUILTIN_WEB_SEARCH_ENGINES,
  DEFAULT_BUILTIN_AGGREGATE_ENGINES,
  DEFAULT_WEB_SEARCH_MAX_RESULTS,
  ENABLED_EXTERNAL_WEB_SEARCH_ADAPTERS,
  formatWebSearchProviderName,
  isAggregateWebSearchProvider,
  MAX_WEB_SEARCH_RESULTS,
  MIN_WEB_SEARCH_MAX_RESULTS,
  normalizeWebSearchAppConfig,
  validateSearxngBaseUrlInput,
  type BuiltinWebSearchEngine,
  type WebSearchAppConfig,
  type WebSearchCredentialStorageMode,
  type WebSearchProvider,
} from "../lib/networkRead";
import type { AppConfig, Lang } from "../lib/appTypes";
import { useAppStore } from "../store/useAppStore";

interface WebSearchSettingsProps {
  config: AppConfig;
  setConfig: (next: AppConfig) => void;
  language: Lang;
}

type TestUiState =
  | { status: "idle" }
  | { status: "running" }
  | { status: "done"; result: WebSearchTestResponse }
  | { status: "error"; message: string; code?: string; userActionRequired?: boolean };

type ServiceAction = "keep" | "replace" | "clear";

function attemptStatusLabel(attempt: WebSearchAttempt, isEn: boolean): string {
  switch (attempt.status) {
    case "ok":
      return isEn ? `${attempt.resultCount} results` : `${attempt.resultCount} 条`;
    case "no_results":
      return isEn ? "Connected, no hits" : "已连通，无命中";
    case "timeout":
      return isEn ? "Timed out" : "超时";
    case "not_started":
      return isEn ? "Not started" : "未启动";
    default:
      return isEn
        ? `Failed (${attempt.errorCode || "error"})`
        : `失败（${attempt.errorCode || "error"}）`;
  }
}

function storageModeLabel(mode: WebSearchCredentialStorageMode, isEn: boolean): string {
  switch (mode) {
    case "keychain":
      return "macOS Keychain";
    case "dpapi":
      return "Windows DPAPI";
    case "restricted_file":
      return isEn ? "Restricted file (0600)" : "受限文件（0600）";
    case "memory_only":
      return isEn ? "Memory only" : "仅内存";
    default:
      return isEn ? "Not configured" : "未配置";
  }
}

export default function WebSearchSettings({
  config,
  setConfig,
  language,
}: WebSearchSettingsProps) {
  const isEn = language === "en";
  const webSearchServiceStatus = useAppStore((s) => s.webSearchServiceStatus);
  const setWebSearchServiceStatus = useAppStore((s) => s.setWebSearchServiceStatus);
  const refreshWebSearchServiceStatus = useAppStore((s) => s.refreshWebSearchServiceStatus);

  const savedConfig = useMemo(
    () => normalizeWebSearchAppConfig(config?.webSearch),
    [config?.webSearch],
  );
  const [draft, setDraft] = useState<WebSearchAppConfig>(savedConfig);
  const [maxResultsText, setMaxResultsText] = useState(String(savedConfig.maxResults));
  const [braveKeyDraft, setBraveKeyDraft] = useState("");
  const [braveAction, setBraveAction] = useState<ServiceAction>("keep");
  const [memoryOnlyBrave, setMemoryOnlyBrave] = useState(false);
  const [showMemoryOnlyOption, setShowMemoryOnlyOption] = useState(false);
  const [searxngUrlDraft, setSearxngUrlDraft] = useState(webSearchServiceStatus.searxngBaseUrl || "");
  const [searxngAction, setSearxngAction] = useState<ServiceAction>("keep");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testState, setTestState] = useState<TestUiState>({ status: "idle" });
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    void refreshWebSearchServiceStatus();
  }, [refreshWebSearchServiceStatus]);

  useEffect(() => {
    if (!dirty) {
      setDraft(savedConfig);
      setMaxResultsText(String(savedConfig.maxResults));
      setSearxngUrlDraft(webSearchServiceStatus.searxngBaseUrl || "");
      setBraveKeyDraft("");
      setBraveAction("keep");
      setSearxngAction("keep");
    }
  }, [savedConfig, dirty, webSearchServiceStatus.searxngBaseUrl]);

  useEffect(() => {
    if (!webSearchServiceStatus.secureStorageAvailable) {
      setShowMemoryOnlyOption(true);
    }
  }, [webSearchServiceStatus.secureStorageAvailable]);

  useEffect(() => {
    return () => {
      testAbortRef.current?.abort();
      testAbortRef.current = null;
    };
  }, []);

  const cancelAndResetTest = () => {
    if (testAbortRef.current) {
      testAbortRef.current.abort();
      testAbortRef.current = null;
    }
    setTestState({ status: "idle" });
    setSaveNotice(null);
    setSaveError(null);
  };

  const parsedMaxResults = useMemo(() => {
    const trimmed = maxResultsText.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value) || value < MIN_WEB_SEARCH_MAX_RESULTS || value > MAX_WEB_SEARCH_RESULTS) {
      return null;
    }
    return value;
  }, [maxResultsText]);

  const effectiveEngines = useMemo<readonly BuiltinWebSearchEngine[]>(() => {
    if (draft.defaultProvider === "aggregate") return DEFAULT_BUILTIN_AGGREGATE_ENGINES;
    if (draft.defaultProvider === "aggregate_custom") return draft.customEngines;
    if ((BUILTIN_WEB_SEARCH_ENGINES as readonly string[]).includes(draft.defaultProvider)) {
      return [draft.defaultProvider as BuiltinWebSearchEngine];
    }
    return [];
  }, [draft.defaultProvider, draft.customEngines]);

  const searxngValidation = useMemo(() => {
    if (searxngAction === "replace") {
      return validateSearxngBaseUrlInput(searxngUrlDraft);
    }
    if (draft.defaultProvider === "searxng" && searxngUrlDraft.trim()) {
      return validateSearxngBaseUrlInput(searxngUrlDraft);
    }
    return null;
  }, [draft.defaultProvider, searxngAction, searxngUrlDraft]);

  const validationError = useMemo(() => {
    if (parsedMaxResults === null) {
      return isEn
        ? `Max results must be an integer from ${MIN_WEB_SEARCH_MAX_RESULTS} to ${MAX_WEB_SEARCH_RESULTS}.`
        : `每次最多返回必须为 ${MIN_WEB_SEARCH_MAX_RESULTS}–${MAX_WEB_SEARCH_RESULTS} 的整数。`;
    }
    if (draft.defaultProvider === "aggregate_custom" && draft.customEngines.length === 0) {
      return isEn
        ? "Select at least one engine for custom aggregation."
        : "自定义聚合至少选择一个搜索引擎。";
    }
    if (braveAction === "replace" && !braveKeyDraft.trim()) {
      return isEn
        ? "Enter a Brave API key or clear the replacement draft."
        : "请输入 Brave API 密钥，或撤销替换草稿。";
    }
    if (searxngValidation && !searxngValidation.ok) {
      return isEn ? searxngValidation.errorEn : searxngValidation.error;
    }
    return null;
  }, [braveAction, braveKeyDraft, draft.customEngines.length, draft.defaultProvider, isEn, parsedMaxResults, searxngValidation]);

  const testValidationError = useMemo(() => {
    if (parsedMaxResults === null) return validationError;
    if (draft.defaultProvider === "aggregate_custom" && draft.customEngines.length === 0) return validationError;
    if (draft.defaultProvider === "brave") {
      const hasDraftKey = Boolean(braveKeyDraft.trim());
      const canUseSaved = braveAction !== "clear" && webSearchServiceStatus.braveConfigured;
      if (!hasDraftKey && !canUseSaved) {
        return isEn ? "Enter a Brave API key to test." : "请先输入或保存 Brave API 密钥后再测试。";
      }
      return null;
    }
    if (draft.defaultProvider === "searxng") {
      if (searxngUrlDraft.trim()) {
        const res = validateSearxngBaseUrlInput(searxngUrlDraft);
        return res.ok ? null : (isEn ? res.errorEn : res.error);
      }
      if (searxngAction !== "clear" && webSearchServiceStatus.searxngConfigured) {
        return null;
      }
      return isEn ? "Enter a SearXNG instance URL to test." : "请先填写或保存 SearXNG 实例地址后再测试。";
    }
    return null;
  }, [
    braveAction,
    braveKeyDraft,
    draft.customEngines.length,
    draft.defaultProvider,
    isEn,
    parsedMaxResults,
    searxngAction,
    searxngUrlDraft,
    validationError,
    webSearchServiceStatus.braveConfigured,
    webSearchServiceStatus.searxngConfigured,
  ]);

  const isExternalProviderEnabled = (provider: "brave" | "searxng") =>
    ENABLED_EXTERNAL_WEB_SEARCH_ADAPTERS[provider];

  const defaultProviderLabel = formatWebSearchProviderName(savedConfig.defaultProvider, isEn ? "en" : "zh");
  const savedEnginesList = useMemo(() => {
    if (savedConfig.defaultProvider === "aggregate") {
      return DEFAULT_BUILTIN_AGGREGATE_ENGINES.map((id) => formatWebSearchProviderName(id, isEn ? "en" : "zh")).join(" / ");
    }
    if (savedConfig.defaultProvider === "aggregate_custom") {
      return savedConfig.customEngines.map((id) => formatWebSearchProviderName(id, isEn ? "en" : "zh")).join(" / ");
    }
    if (savedConfig.defaultProvider === "brave") {
      if (!ENABLED_EXTERNAL_WEB_SEARCH_ADAPTERS.brave) {
        return isEn ? "Brave Search (adapter disabled)" : "Brave Search（当前已停用）";
      }
      return webSearchServiceStatus.braveConfigured
        ? "Brave Search"
        : (isEn ? "Brave Search (API key not configured)" : "Brave Search（尚未配置密钥）");
    }
    if (savedConfig.defaultProvider === "searxng") {
      if (!ENABLED_EXTERNAL_WEB_SEARCH_ADAPTERS.searxng) {
        return isEn ? "SearXNG (adapter disabled)" : "SearXNG（当前已停用）";
      }
      return webSearchServiceStatus.searxngConfigured
        ? "SearXNG"
        : (isEn ? "SearXNG (instance URL not configured)" : "SearXNG（尚未配置地址）");
    }
    return defaultProviderLabel;
  }, [
    defaultProviderLabel,
    isEn,
    savedConfig.customEngines,
    savedConfig.defaultProvider,
    webSearchServiceStatus.braveConfigured,
    webSearchServiceStatus.searxngConfigured,
  ]);

  const draftEnginesDisplay = useMemo(() => {
    if (draft.defaultProvider === "aggregate") {
      return DEFAULT_BUILTIN_AGGREGATE_ENGINES.map((id) => formatWebSearchProviderName(id, isEn ? "en" : "zh")).join(isEn ? ", " : "、");
    }
    if (draft.defaultProvider === "aggregate_custom") {
      return draft.customEngines.map((id) => formatWebSearchProviderName(id, isEn ? "en" : "zh")).join(isEn ? ", " : "、");
    }
    return formatWebSearchProviderName(draft.defaultProvider, isEn ? "en" : "zh");
  }, [draft.customEngines, draft.defaultProvider, isEn]);

  const handleProviderChange = (nextProvider: WebSearchProvider) => {
    cancelAndResetTest();
    setDirty(true);
    setDraft((current) => ({ ...current, defaultProvider: nextProvider }));
  };

  const handleToggleCustomEngine = (engine: BuiltinWebSearchEngine) => {
    cancelAndResetTest();
    setDirty(true);
    setDraft((current) => {
      const exists = current.customEngines.includes(engine);
      const next = exists
        ? current.customEngines.filter((item) => item !== engine)
        : BUILTIN_WEB_SEARCH_ENGINES.filter((item) => item === engine || current.customEngines.includes(item));
      return { ...current, customEngines: next };
    });
  };

  const handleMaxResultsChange = (value: string) => {
    cancelAndResetTest();
    setDirty(true);
    setMaxResultsText(value);
  };

  const handleBraveKeyChange = (value: string) => {
    cancelAndResetTest();
    setDirty(true);
    setBraveKeyDraft(value);
    if (value.trim()) {
      setBraveAction("replace");
    } else if (braveAction === "replace") {
      setBraveAction("keep");
    }
  };

  const handleClearBrave = () => {
    cancelAndResetTest();
    setDirty(true);
    setBraveKeyDraft("");
    setBraveAction(webSearchServiceStatus.braveConfigured ? "clear" : "keep");
  };

  const handleMemoryOnlyChange = (checked: boolean) => {
    cancelAndResetTest();
    setDirty(true);
    setMemoryOnlyBrave(checked);
  };

  const handleSearxngUrlChange = (value: string) => {
    cancelAndResetTest();
    setDirty(true);
    setSearxngUrlDraft(value);
    const trimmed = value.trim();
    if (!trimmed) {
      setSearxngAction(webSearchServiceStatus.searxngConfigured ? "clear" : "keep");
    } else if (trimmed === (webSearchServiceStatus.searxngBaseUrl || "").trim()) {
      setSearxngAction("keep");
    } else {
      setSearxngAction("replace");
    }
  };

  const handleClearSearxng = () => {
    cancelAndResetTest();
    setDirty(true);
    setSearxngUrlDraft("");
    setSearxngAction(webSearchServiceStatus.searxngConfigured ? "clear" : "keep");
  };

  const handleTestSearch = async () => {
    if (testValidationError || parsedMaxResults === null) return;
    cancelAndResetTest();
    const controller = new AbortController();
    testAbortRef.current = controller;
    setTestState({ status: "running" });
    try {
      const requestPayload = {
        provider: draft.defaultProvider,
        ...(isAggregateWebSearchProvider(draft.defaultProvider)
          ? { engines: effectiveEngines }
          : {}),
        maxResults: parsedMaxResults,
        ...(draft.defaultProvider === "brave"
          ? (braveKeyDraft.trim()
              ? { braveApiKey: braveKeyDraft.trim() }
              : { useSavedCredentials: true })
          : {}),
        ...(draft.defaultProvider === "searxng"
          ? (searxngUrlDraft.trim() && searxngUrlDraft.trim() !== (webSearchServiceStatus.searxngBaseUrl || "").trim()
              ? { searxngBaseUrl: searxngUrlDraft.trim() }
              : { useSavedCredentials: true })
          : {}),
      };
      const result = await testWebSearch(requestPayload, controller.signal);
      if (testAbortRef.current !== controller || controller.signal.aborted) return;
      setTestState({ status: "done", result });
    } catch (error) {
      if (testAbortRef.current !== controller || controller.signal.aborted) return;
      const msg = error instanceof Error ? error.message : String(error);
      const code = error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code || "")
        : undefined;
      const userActionRequired = Boolean(
        error && typeof error === "object" && "userActionRequired" in error
        && (error as { userActionRequired?: unknown }).userActionRequired === true,
      );
      setTestState({ status: "error", message: msg, code, userActionRequired });
    } finally {
      if (testAbortRef.current === controller) {
        testAbortRef.current = null;
      }
    }
  };

  const handleCancelTest = () => {
    if (testAbortRef.current) {
      testAbortRef.current.abort();
      testAbortRef.current = null;
    }
    setTestState({
      status: "done",
      result: {
        ok: false,
        outcome: "cancelled",
        provider: draft.defaultProvider,
        query: "MAIN web search test",
        totalResults: 0,
        elapsedMs: 0,
        attempts: [],
        errorCode: "cancelled",
        message: isEn ? "Test cancelled." : "已取消测试。",
        userActionRequired: false,
      },
    });
  };

  const handleSave = async () => {
    if (validationError || parsedMaxResults === null || saving) return;
    setSaveError(null);
    setSaveNotice(null);
    const hasServiceChanges = braveAction !== "keep" || searxngAction !== "keep";
    if (hasServiceChanges) {
      setSaving(true);
      try {
        const updatedStatus = await saveWebSearchServiceConfig({
          braveAction,
          ...(braveAction === "replace"
            ? { braveApiKey: braveKeyDraft.trim(), memoryOnlyBrave }
            : {}),
          searxngAction,
          ...(searxngAction === "replace"
            ? { searxngBaseUrl: searxngUrlDraft.trim() }
            : {}),
        });
        setWebSearchServiceStatus(updatedStatus);
        setBraveKeyDraft("");
        setBraveAction("keep");
        setSearxngUrlDraft(updatedStatus.searxngBaseUrl || "");
        setSearxngAction("keep");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/keychain|dpapi|secure storage|credential|storage/i.test(message)) {
          setShowMemoryOnlyOption(true);
        }
        setSaveError(message);
        setSaving(false);
        return;
      }
      setSaving(false);
    }

    const normalized = normalizeWebSearchAppConfig({
      defaultProvider: draft.defaultProvider,
      customEngines: draft.customEngines,
      maxResults: parsedMaxResults,
    });
    setConfig({
      ...config,
      webSearch: normalized,
    });
    setDraft(normalized);
    setMaxResultsText(String(normalized.maxResults));
    setDirty(false);
    setSaveNotice(
      isEn
        ? "Saved. Existing sessions keep their current switch; new submissions following default will use the updated source. Changing or clearing API bindings blocks older tasks from reusing them."
        : "已保存。不会自动开启网络，也不会改写已接纳回合；跟随默认的会话下次提交将使用新配置。更换或清除 API 绑定会阻止旧任务后续沿用。",
    );
  };

  const handleCancelEdit = () => {
    cancelAndResetTest();
    setDraft(savedConfig);
    setMaxResultsText(String(savedConfig.maxResults));
    setBraveKeyDraft("");
    setBraveAction("keep");
    setMemoryOnlyBrave(false);
    setSearxngUrlDraft(webSearchServiceStatus.searxngBaseUrl || "");
    setSearxngAction("keep");
    setSaveError(null);
    setDirty(false);
  };

  return (
    <section
      id="settings-web-search-section"
      data-testid="web-search-settings-card"
      className="settings-card"
      aria-labelledby="settings-web-search-heading"
    >
      <div className="settings-row is-responsive">
        <div className="min-w-0">
          <p id="settings-web-search-heading" className="settings-label">
            {isEn ? "Web Search" : "联网搜索"}
          </p>
          <p className="settings-help">
            {isEn
              ? `New sessions stay offline by default. Sessions following default will use: ${savedEnginesList} (max ${savedConfig.maxResults}).`
              : `新会话默认关闭联网。跟随默认的会话下次提交将使用：${savedEnginesList}（最多 ${savedConfig.maxResults} 条）。`}
          </p>
        </div>
      </div>

      <div className="settings-row is-responsive">
        <div className="min-w-0">
          <label htmlFor="settings-web-search-provider" className="settings-label">
            {isEn ? "Default search method" : "默认搜索方式"}
          </label>
          <p className="settings-help">
            {isEn
              ? "Choose a built-in engine, aggregation, or an external service. Switching modes never clears saved credentials."
              : "可选原五源单源、多源聚合或独立外部服务。切换默认方式不会清除已保存凭据。"}
          </p>
        </div>
        <select
          id="settings-web-search-provider"
          data-testid="web-search-default-provider"
          value={draft.defaultProvider}
          onChange={(e) => handleProviderChange(e.target.value as WebSearchProvider)}
          className="settings-field settings-inline-select"
        >
          <optgroup label={isEn ? "Single engine" : "单一搜索源"}>
            {BUILTIN_WEB_SEARCH_ENGINES.map((engine) => (
              <option key={engine} value={engine}>
                {formatWebSearchProviderName(engine, isEn ? "en" : "zh")}
              </option>
            ))}
          </optgroup>
          <optgroup label={isEn ? "Aggregation" : "多源聚合"}>
            <option value="aggregate">
              {isEn ? "Built-in Aggregate (Yahoo, DuckDuckGo, Bing)" : "内置聚合（Yahoo、DuckDuckGo、Bing）"}
            </option>
            <option value="aggregate_custom">
              {isEn ? "Custom Aggregate" : "自定义聚合"}
            </option>
          </optgroup>
          {(isExternalProviderEnabled("brave") || isExternalProviderEnabled("searxng")) && (
            <optgroup label={isEn ? "External API" : "外部服务"}>
              {isExternalProviderEnabled("brave") && <option value="brave">Brave Search</option>}
              {isExternalProviderEnabled("searxng") && <option value="searxng">SearXNG</option>}
            </optgroup>
          )}
        </select>
      </div>

      {isAggregateWebSearchProvider(draft.defaultProvider) && (
        <div className="settings-row is-responsive">
          <div className="w-full min-w-0">
            <p className="settings-label">
              {isEn ? "Aggregate engines" : "聚合引擎"}
            </p>
            <p className="settings-help" data-testid="web-search-aggregate-disclosure">
              {isEn
                ? `The same query may be sent to: ${draftEnginesDisplay || "none"}`
                : `同一查询可能发送给以下服务：${draftEnginesDisplay || "未选择"}`}
            </p>
            {draft.defaultProvider === "aggregate_custom" && (
              <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label={isEn ? "Custom aggregate engines" : "自定义聚合引擎"}>
                {BUILTIN_WEB_SEARCH_ENGINES.map((engine) => {
                  const checked = draft.customEngines.includes(engine);
                  return (
                    <label
                      key={engine}
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] transition-colors ${
                        checked
                          ? "border-[var(--accent)] bg-[var(--accent-subtle)] text-[var(--surface-text-strong)]"
                          : "border-[var(--surface-border)] text-[var(--surface-text)]"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        data-testid={`web-search-custom-engine-${engine}`}
                        onChange={() => handleToggleCustomEngine(engine)}
                      />
                      <span>{formatWebSearchProviderName(engine, isEn ? "en" : "zh")}</span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {draft.defaultProvider === "brave" && (
        <div className="settings-row is-responsive" data-testid="web-search-brave-section">
          <div className="w-full min-w-0 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="settings-web-search-brave-key" className="settings-label">
                {isEn ? "Brave Search API key" : "Brave Search API 密钥"}
              </label>
              <span
                data-testid="web-search-brave-status"
                className="rounded-md border border-[var(--surface-border)] px-2 py-0.5 text-[11px] text-[var(--surface-text-muted)]"
              >
                {braveAction === "clear"
                  ? (isEn ? "Will clear on save" : "保存时清除")
                  : webSearchServiceStatus.braveConfigured
                    ? `${isEn ? "Configured" : "已配置"} · ${storageModeLabel(webSearchServiceStatus.braveStorageMode, isEn)}`
                    : (isEn ? "Not configured" : "未配置")}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="settings-web-search-brave-key"
                data-testid="web-search-brave-key-input"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={braveKeyDraft}
                onChange={(e) => handleBraveKeyChange(e.target.value)}
                placeholder={
                  webSearchServiceStatus.braveConfigured
                    ? (isEn ? "Enter a new key to replace saved key" : "输入新密钥以替换已保存密钥")
                    : (isEn ? "Enter Brave Subscription Token" : "输入 Brave Subscription Token")
                }
                className="settings-field min-w-0 flex-1"
              />
              {(webSearchServiceStatus.braveConfigured || braveKeyDraft.length > 0 || braveAction === "clear") && (
                <button
                  type="button"
                  data-testid="web-search-brave-clear"
                  onClick={handleClearBrave}
                  className="settings-button shrink-0"
                >
                  {isEn ? "Clear key" : "清除密钥"}
                </button>
              )}
            </div>
            {(!webSearchServiceStatus.secureStorageAvailable || showMemoryOnlyOption || memoryOnlyBrave) && (
              <label className="flex cursor-pointer items-start gap-2 text-[12px] text-[var(--surface-text-muted)]">
                <input
                  type="checkbox"
                  data-testid="web-search-brave-memory-only"
                  checked={memoryOnlyBrave}
                  onChange={(e) => handleMemoryOnlyChange(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  {!webSearchServiceStatus.secureStorageAvailable
                    ? (isEn
                        ? "OS secure storage is unavailable on this platform. Store API key in memory only for this app session."
                        : "当前平台无可用系统安全存储，勾选后仅在内存中保留密钥（重启后需重新输入）。")
                    : (isEn
                        ? "Keep API key in memory only (not persisted across restarts)."
                        : "仅在内存中保留 API 密钥（重启后自动清除）。")}
                </span>
              </label>
            )}
            <p className="settings-help">
              {isEn
                ? "Keys are never read back, logged, or synced. Replacing or clearing the key revokes the old binding so queued/running tasks cannot reuse it (configuration_changed)."
                : "密钥不会回读、写入日志或持久化设置。更换或清除密钥会使旧绑定失效，阻止旧任务后续沿用（configuration_changed）。"}
            </p>
          </div>
        </div>
      )}

      {draft.defaultProvider === "searxng" && (
        <div className="settings-row is-responsive" data-testid="web-search-searxng-section">
          <div className="w-full min-w-0 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="settings-web-search-searxng-url" className="settings-label">
                {isEn ? "SearXNG instance base URL" : "SearXNG 实例基础地址"}
              </label>
              <span
                data-testid="web-search-searxng-status"
                className="rounded-md border border-[var(--surface-border)] px-2 py-0.5 text-[11px] text-[var(--surface-text-muted)]"
              >
                {searxngAction === "clear"
                  ? (isEn ? "Will clear on save" : "保存时清除")
                  : webSearchServiceStatus.searxngConfigured
                    ? `${isEn ? "Configured" : "已配置"} · ${
                        webSearchServiceStatus.searxngScope === "explicit_local"
                          ? (isEn ? "Local / LAN" : "本机 / 局域网")
                          : "HTTPS"
                      }`
                    : (isEn ? "Not configured" : "未配置")}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="settings-web-search-searxng-url"
                data-testid="web-search-searxng-url-input"
                type="url"
                autoComplete="off"
                spellCheck={false}
                value={searxngUrlDraft}
                onChange={(e) => handleSearxngUrlChange(e.target.value)}
                placeholder="http://127.0.0.1:8888"
                className="settings-field min-w-0 flex-1"
              />
              {(webSearchServiceStatus.searxngConfigured || searxngUrlDraft.length > 0) && (
                <button
                  type="button"
                  data-testid="web-search-searxng-clear"
                  onClick={handleClearSearxng}
                  className="settings-button shrink-0"
                >
                  {isEn ? "Clear URL" : "清除地址"}
                </button>
              )}
            </div>
            <p className="settings-help">
              {isEn
                ? "Enable format=json on your SearXNG instance. Deployment subpaths are preserved and /search is appended once. Public instances require HTTPS; HTTP is limited to explicit localhost or LAN hosts. Replacing or clearing blocks older tasks from reusing the old binding."
                : "请确保实例启用了 JSON 输出（format=json）。自动保留部署子路径并只追加一次 /search。公网实例必须使用 HTTPS，HTTP 仅限显式本机或局域网地址。更换或清除会阻止旧任务沿用旧绑定。"}
            </p>
          </div>
        </div>
      )}

      <div className="settings-row is-responsive">
        <div className="min-w-0">
          <label htmlFor="settings-web-search-max-results" className="settings-label">
            {isEn ? "Max results per search" : "每次最多返回"}
          </label>
          <p className="settings-help">
            {isEn
              ? `Integer ${MIN_WEB_SEARCH_MAX_RESULTS}–${MAX_WEB_SEARCH_RESULTS} (default ${DEFAULT_WEB_SEARCH_MAX_RESULTS}). Total after deduplication; actual results may be fewer. Models may request fewer.`
              : `整数 ${MIN_WEB_SEARCH_MAX_RESULTS}–${MAX_WEB_SEARCH_RESULTS}（默认 ${DEFAULT_WEB_SEARCH_MAX_RESULTS}）。去重后总数，实际可能更少；模型可以请求更少。`}
          </p>
        </div>
        <input
          id="settings-web-search-max-results"
          data-testid="web-search-max-results"
          type="number"
          min={MIN_WEB_SEARCH_MAX_RESULTS}
          max={MAX_WEB_SEARCH_RESULTS}
          step={1}
          value={maxResultsText}
          onChange={(e) => handleMaxResultsChange(e.target.value)}
          className="settings-field w-24 text-right"
        />
      </div>

      {validationError && (
        <p className="px-4 pb-2 text-[12px] text-[var(--danger,#dc2626)]" role="alert" data-testid="web-search-validation-error">
          {validationError}
        </p>
      )}

      <div className="settings-row is-responsive">
        <div className="min-w-0">
          <p className="settings-label">
            {isEn ? "Test search" : "测试搜索"}
          </p>
          <p className="settings-help">
            {draft.defaultProvider === "brave"
              ? (isEn
                  ? `Target: api.search.brave.com (may consume API quota). Uses fixed query "MAIN web search test" with current draft without saving or changing session permissions.`
                  : `目标：api.search.brave.com（可能消耗 API 额度）。使用当前草稿和固定无隐私词 MAIN web search test，不落盘、不改变会话授权。`)
              : draft.defaultProvider === "searxng"
                ? (isEn
                    ? `Target: configured SearXNG instance. Uses fixed query "MAIN web search test" with current draft without saving or changing session permissions.`
                    : `目标：当前草稿或已保存的 SearXNG 实例。使用固定无隐私词 MAIN web search test，不落盘、不改变会话授权。`)
                : (isEn
                    ? `Target: ${draftEnginesDisplay}. Uses fixed query "MAIN web search test" without touching session permissions.`
                    : `目标：${draftEnginesDisplay}。使用固定无隐私词 MAIN web search test，不改变会话联网授权。`)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {testState.status === "running" ? (
            <button
              type="button"
              data-testid="web-search-test-cancel"
              onClick={handleCancelTest}
              className="settings-button"
            >
              {isEn ? "Cancel test" : "取消测试"}
            </button>
          ) : (
            <button
              type="button"
              data-testid="web-search-test-button"
              disabled={Boolean(testValidationError)}
              onClick={() => void handleTestSearch()}
              className="settings-button"
            >
              {isEn ? "Test search" : "测试搜索"}
            </button>
          )}
        </div>
      </div>

      {testState.status === "done" && (
        <div className="mx-4 mb-3 rounded-lg border border-[var(--surface-border)] bg-[var(--surface-2,transparent)] p-3 text-[12px]" role="status" data-testid="web-search-test-result">
          <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
            <span>
              {testState.result.outcome === "results"
                ? (isEn ? `Connected · ${testState.result.totalResults} results` : `有可用结果 · 共 ${testState.result.totalResults} 条`)
                : testState.result.outcome === "partial"
                  ? (isEn ? `Partial · ${testState.result.totalResults} results` : `部分可用 · 共 ${testState.result.totalResults} 条`)
                  : testState.result.outcome === "no_results"
                    ? (isEn ? "Connected, no matching hits" : "已连通，无命中")
                    : testState.result.outcome === "cancelled"
                      ? (isEn ? "Cancelled" : "已取消")
                      : (isEn ? "Test failed" : "测试失败")}
            </span>
            {testState.result.elapsedMs > 0 && (
              <span className="text-[var(--surface-text-muted)]">{testState.result.elapsedMs} ms</span>
            )}
          </div>
          {testState.result.message && testState.result.outcome !== "results" && testState.result.outcome !== "partial" && (
            <p className="mt-1 break-words text-[var(--surface-text-muted)]">{testState.result.message}</p>
          )}
          {testState.result.attempts.length > 0 && (
            <ul className="mt-2 space-y-1">
              {testState.result.attempts.map((attempt) => (
                <li key={attempt.provider} className="flex items-center justify-between gap-2 text-[var(--surface-text-muted)]">
                  <span>{formatWebSearchProviderName(attempt.provider, isEn ? "en" : "zh")}</span>
                  <span>{attemptStatusLabel(attempt, isEn)} · {attempt.elapsedMs} ms</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {testState.status === "error" && (
        <div className="mx-4 mb-3 break-words rounded-lg border border-[var(--danger,#dc2626)]/40 p-3 text-[12px] text-[var(--danger,#dc2626)]" role="alert" data-testid="web-search-test-error">
          {testState.code ? `[${testState.code}] ` : ""}{testState.message}
        </div>
      )}

      {saveError && (
        <p className="px-4 pb-2 break-words text-[12px] text-[var(--danger,#dc2626)]" role="alert" data-testid="web-search-save-error">
          {saveError}
        </p>
      )}

      {saveNotice && (
        <p className="px-4 pb-2 text-[12px] text-[var(--surface-text-muted)]" role="status" data-testid="web-search-save-notice">
          {saveNotice}
        </p>
      )}

      <div className="settings-row is-responsive">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="web-search-save-button"
            disabled={Boolean(validationError) || !dirty || saving}
            onClick={() => void handleSave()}
            className="settings-button is-primary theme-bg"
          >
            {saving
              ? (isEn ? "Saving…" : "保存中…")
              : (isEn ? "Save search settings" : "保存搜索设置")}
          </button>
          <button
            type="button"
            data-testid="web-search-cancel-button"
            disabled={!dirty || saving}
            onClick={handleCancelEdit}
            className="settings-button"
          >
            {isEn ? "Cancel" : "取消"}
          </button>
        </div>
      </div>
    </section>
  );
}
