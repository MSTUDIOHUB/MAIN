import { expect, test, type Page } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

type Theme = "light" | "dark" | "black";

interface MockWebSearchState {
  braveConfigured: boolean;
  braveBindingRevision: string | null;
  braveStorageMode: "keychain" | "dpapi" | "restricted_file" | "memory_only" | "none";
  searxngConfigured: boolean;
  searxngBaseUrl: string;
  searxngBindingRevision: string | null;
  searxngScope: "public_https" | "explicit_local" | "none";
  secureStorageAvailable: boolean;
  loaded: boolean;
  revCounter: number;
  testMode: "results" | "partial" | "no_results" | "hang";
  lastTestRequest: Record<string, unknown> | null;
  saveCalls: Record<string, unknown>[];
  cancelRequestIds: string[];
  webSearchCalls: Record<string, unknown>[];
}

async function installWebSearchMocks(page: Page, overrides: Partial<MockWebSearchState> = {}) {
  await installCapsuleFixtureStartup(page);
  await page.addInitScript((init) => {
    const state = {
      braveConfigured: false,
      braveBindingRevision: null as string | null,
      braveStorageMode: "none" as const,
      searxngConfigured: false,
      searxngBaseUrl: "",
      searxngBindingRevision: null as string | null,
      searxngScope: "none" as const,
      secureStorageAvailable: true,
      loaded: true,
      revCounter: 0,
      testMode: "results" as "results" | "partial" | "no_results" | "hang",
      lastTestRequest: null as Record<string, unknown> | null,
      saveCalls: [] as Record<string, unknown>[],
      cancelRequestIds: [] as string[],
      webSearchCalls: [] as Record<string, unknown>[],
      ...init,
    };
    (window as any).__WEB_SEARCH_E2E__ = state;

    const patchInvoke = () => {
      const host = (window as any).__TAURI_INTERNALS__;
      if (!host || host.__webSearchPatched) return;
      const origInvoke = host.invoke.bind(host);
      host.__webSearchPatched = true;
      host.invoke = async (command: string, args: any = {}) => {
        if (command === "get_web_search_service_config") {
          return {
            braveConfigured: state.braveConfigured,
            braveBindingRevision: state.braveBindingRevision,
            braveStorageMode: state.braveStorageMode,
            searxngConfigured: state.searxngConfigured,
            searxngBaseUrl: state.searxngBaseUrl,
            searxngBindingRevision: state.searxngBindingRevision,
            searxngScope: state.searxngScope,
            secureStorageAvailable: state.secureStorageAvailable,
            loaded: state.loaded,
          };
        }
        if (command === "save_web_search_service_config") {
          const req = args?.request ?? {};
          // Store a redacted copy without keeping raw secret values outside mock behavior.
          state.saveCalls.push({
            braveAction: req.braveAction,
            hasBraveKey: Boolean(req.braveApiKey),
            memoryOnlyBrave: req.memoryOnlyBrave,
            searxngAction: req.searxngAction,
            searxngBaseUrl: req.searxngBaseUrl,
          });
          if (req.braveAction === "replace") {
            state.revCounter += 1;
            state.braveConfigured = true;
            state.braveBindingRevision = `brave-rev-${state.revCounter}`;
            state.braveStorageMode = req.memoryOnlyBrave ? "memory_only" : "keychain";
          } else if (req.braveAction === "clear") {
            state.revCounter += 1;
            state.braveConfigured = false;
            state.braveBindingRevision = null;
            state.braveStorageMode = "none";
          }
          if (req.searxngAction === "replace") {
            const cleaned = String(req.searxngBaseUrl || "").trim().replace(/\/+$/, "").replace(/\/search$/, "");
            state.revCounter += 1;
            state.searxngConfigured = true;
            state.searxngBaseUrl = cleaned;
            state.searxngBindingRevision = `searx-rev-${state.revCounter}`;
            state.searxngScope = /^http:\/\/(127\.|localhost|192\.168\.|10\.)/.test(cleaned)
              ? "explicit_local"
              : "public_https";
          } else if (req.searxngAction === "clear") {
            state.revCounter += 1;
            state.searxngConfigured = false;
            state.searxngBaseUrl = "";
            state.searxngBindingRevision = null;
            state.searxngScope = "none";
          }
          return {
            braveConfigured: state.braveConfigured,
            braveBindingRevision: state.braveBindingRevision,
            braveStorageMode: state.braveStorageMode,
            searxngConfigured: state.searxngConfigured,
            searxngBaseUrl: state.searxngBaseUrl,
            searxngBindingRevision: state.searxngBindingRevision,
            searxngScope: state.searxngScope,
            secureStorageAvailable: state.secureStorageAvailable,
            loaded: true,
          };
        }
        if (command === "clear_web_search_service_config") {
          const target = args?.request?.target;
          if (target === "brave" || target === "all") {
            state.revCounter += 1;
            state.braveConfigured = false;
            state.braveBindingRevision = null;
            state.braveStorageMode = "none";
          }
          if (target === "searxng" || target === "all") {
            state.revCounter += 1;
            state.searxngConfigured = false;
            state.searxngBaseUrl = "";
            state.searxngBindingRevision = null;
            state.searxngScope = "none";
          }
          return {
            braveConfigured: state.braveConfigured,
            braveBindingRevision: state.braveBindingRevision,
            braveStorageMode: state.braveStorageMode,
            searxngConfigured: state.searxngConfigured,
            searxngBaseUrl: state.searxngBaseUrl,
            searxngBindingRevision: state.searxngBindingRevision,
            searxngScope: state.searxngScope,
            secureStorageAvailable: state.secureStorageAvailable,
            loaded: true,
          };
        }
        if (command === "test_web_search") {
          const req = args?.request ?? {};
          state.lastTestRequest = req;
          if (state.testMode === "hang") {
            return await new Promise((_resolve, reject) => {
              const check = setInterval(() => {
                if (state.cancelRequestIds.includes(req.requestId)) {
                  clearInterval(check);
                  reject(JSON.stringify({ code: "cancelled", message: "Search test cancelled", userActionRequired: false }));
                }
              }, 20);
            });
          }
          if (state.testMode === "no_results") {
            return {
              ok: true,
              outcome: "no_results",
              provider: req.provider,
              query: "MAIN web search test",
              totalResults: 0,
              elapsedMs: 42,
              attempts: [{ provider: req.provider, resultCount: 0, status: "no_results", errorCode: "no_results", elapsedMs: 42 }],
              message: "No hits",
              userActionRequired: false,
            };
          }
          if (state.testMode === "partial") {
            return {
              ok: true,
              outcome: "partial",
              provider: req.provider,
              query: "MAIN web search test",
              totalResults: 3,
              elapsedMs: 180,
              attempts: [
                { provider: "quark", resultCount: 2, status: "ok", elapsedMs: 85 },
                { provider: "bing", resultCount: 1, status: "ok", elapsedMs: 110 },
                { provider: "baidu", resultCount: 0, status: "timeout", errorCode: "timeout", elapsedMs: 180 },
              ],
              userActionRequired: false,
            };
          }
          return {
            ok: true,
            outcome: "results",
            provider: req.provider,
            query: "MAIN web search test",
            totalResults: Math.min(Number(req.maxResults || 5), 3),
            elapsedMs: 65,
            attempts: [{ provider: req.provider, resultCount: Math.min(Number(req.maxResults || 5), 3), status: "ok", elapsedMs: 65 }],
            userActionRequired: false,
          };
        }
        if (command === "cancel_proxy_request") {
          if (args?.requestId) state.cancelRequestIds.push(String(args.requestId));
          return null;
        }
        if (command === "web_search") {
          state.webSearchCalls.push(args);
          return {
            query: args?.query || "",
            provider: args?.policy?.provider || args?.provider || "yahoo",
            results: [{ title: "A", url: "https://example.org/a", snippet: "s", source: "Bing" }],
            truncated: false,
          };
        }
        return origInvoke(command, args);
      };
    };
    patchInvoke();
    setTimeout(patchInvoke, 0);
  }, overrides);
}

async function setThemeAndLang(page: Page, themeMode: Theme, language: "zh" | "en") {
  await page.evaluate(async ({ themeMode, language }) => {
    const storeUrl = performance.getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
    const { useAppStore } = await import(storeUrl);
    useAppStore.getState().setConfig((config: object) => ({ ...config, themeMode, language }));
  }, { themeMode, language });
  await expect(page.locator("html")).toHaveAttribute("data-theme", themeMode);
}

test("web search settings and composer popover render cleanly in light, dark, black themes and narrow viewport", async ({ page }, testInfo) => {
  await installWebSearchMocks(page, {
    braveConfigured: true,
    braveBindingRevision: "brave-rev-1",
    braveStorageMode: "keychain",
    searxngConfigured: true,
    searxngBaseUrl: "http://127.0.0.1:8888/searx",
    searxngBindingRevision: "searx-rev-1",
    searxngScope: "explicit_local",
  });
  await page.goto("/");
  await expect(page.getByTestId("composer-web-search-toggle")).toBeVisible();

  for (const theme of ["light", "dark", "black"] as const) {
    await setThemeAndLang(page, theme, "zh");
    const toggle = page.getByTestId("composer-web-search-toggle");
    await toggle.click();
    const panel = page.getByTestId("composer-web-search-panel");
    await expect(panel).toBeVisible();
    const box = await panel.boundingBox();
    expect(box?.width ?? 999).toBeLessThan(300);
    await panel.screenshot({ path: testInfo.outputPath(`composer-web-search-${theme}.png`), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(toggle).toBeFocused();

    await page.getByTestId("workspace-sidebar").getByRole("button", { name: "系统设置", exact: true }).click();
    const card = page.getByTestId("web-search-settings-card");
    await card.scrollIntoViewIfNeeded();
    await expect(card).toBeVisible();
    await card.screenshot({ path: testInfo.outputPath(`web-search-settings-${theme}.png`), animations: "disabled" });
    await page.getByTestId("settings-close").click();
    await expect(page.getByTestId("settings-dialog")).toBeHidden();
  }

  // English + narrow viewport (390px) overflow & popover width check
  await page.setViewportSize({ width: 390, height: 780 });
  await setThemeAndLang(page, "dark", "en");
  const toggle = page.getByTestId("composer-web-search-toggle");
  await toggle.focus();
  await page.keyboard.press("Space");
  const panel = page.getByTestId("composer-web-search-panel");
  await expect(panel).toBeVisible();
  expect((await panel.boundingBox())?.width ?? 999).toBeLessThan(300);
  await expect(panel.getByTestId("composer-manage-web-search-settings")).toContainText("Manage search settings");
  await page.keyboard.press("Escape");
  await expect(toggle).toBeFocused();
});

test("settings test search supports results, partial, no_results, cancel, stale reset, cancel edit, and reload persistence", async ({ page }) => {
  await installWebSearchMocks(page);
  await page.goto("/");
  await setThemeAndLang(page, "dark", "zh");
  await page.getByTestId("composer-web-search-toggle").click();
  await page.getByTestId("composer-manage-web-search-settings").click();

  const card = page.getByTestId("web-search-settings-card");
  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeVisible();

  await page.getByTestId("web-search-default-provider").selectOption("aggregate_custom");
  await expect(page.getByTestId("web-search-aggregate-disclosure")).toBeVisible();
  await page.getByTestId("web-search-custom-engine-quark").check();
  await page.getByTestId("web-search-custom-engine-bing").check();
  await page.getByTestId("web-search-custom-engine-baidu").check();
  await page.getByTestId("web-search-max-results").fill("3");

  // results
  await page.getByTestId("web-search-test-button").click();
  await expect(page.getByTestId("web-search-test-result")).toContainText("有可用结果");

  // editing draft clears stale result
  await page.getByTestId("web-search-max-results").fill("4");
  await expect(page.getByTestId("web-search-test-result")).toBeHidden();
  await page.getByTestId("web-search-max-results").fill("3");

  // partial
  await page.evaluate(() => { (window as any).__WEB_SEARCH_E2E__.testMode = "partial"; });
  await page.getByTestId("web-search-test-button").click();
  await expect(page.getByTestId("web-search-test-result")).toContainText("部分可用");
  await expect(page.getByTestId("web-search-test-result")).toContainText("超时");

  // no_results
  await page.evaluate(() => { (window as any).__WEB_SEARCH_E2E__.testMode = "no_results"; });
  await page.getByTestId("web-search-test-button").click();
  await expect(page.getByTestId("web-search-test-result")).toContainText("已连通，无命中");

  // cancel in-flight test sends cancel_proxy_request with matching requestId
  await page.evaluate(() => { (window as any).__WEB_SEARCH_E2E__.testMode = "hang"; });
  await page.getByTestId("web-search-test-button").click();
  await expect(page.getByTestId("web-search-test-cancel")).toBeVisible();
  await page.getByTestId("web-search-test-cancel").click();
  await expect(page.getByTestId("web-search-test-result")).toContainText("已取消");
  const cancelCheck = await page.evaluate(() => {
    const s = (window as any).__WEB_SEARCH_E2E__;
    return {
      lastReqId: s.lastTestRequest?.requestId,
      cancelled: s.cancelRequestIds,
    };
  });
  expect(cancelCheck.cancelled).toContain(cancelCheck.lastReqId);

  // cancel edit discards unsaved draft
  await page.getByTestId("web-search-cancel-button").click();
  await expect(page.getByTestId("web-search-default-provider")).toHaveValue("yahoo");

  // save & reload persists preferences while session remains offline
  await page.getByTestId("web-search-default-provider").selectOption("aggregate_custom");
  await page.getByTestId("web-search-custom-engine-quark").check();
  await page.getByTestId("web-search-custom-engine-bing").check();
  await page.getByTestId("web-search-custom-engine-baidu").check();
  await page.getByTestId("web-search-max-results").fill("3");
  await page.getByTestId("web-search-save-button").click();
  await expect(page.getByTestId("web-search-save-notice")).toBeVisible();

  await page.reload();
  await expect(page.getByTestId("composer-web-search-toggle")).toHaveAttribute("aria-pressed", "false");
  await page.getByTestId("composer-web-search-toggle").click();
  await page.getByTestId("composer-manage-web-search-settings").click();
  await expect(page.getByTestId("web-search-default-provider")).toHaveValue("aggregate_custom");
  await expect(page.getByTestId("web-search-max-results")).toHaveValue("3");
});

test("brave and searxng draft test, secret non-persistence, invalid-binding repair, and UI-to-IPC consistency", async ({ page }) => {
  const sentinelKey = "SENTINEL_BRAVE_E2E_KEY_77777";
  await installWebSearchMocks(page);
  await page.goto("/");
  await setThemeAndLang(page, "light", "zh");
  await page.getByTestId("composer-web-search-toggle").click();
  await page.getByTestId("composer-manage-web-search-settings").click();

  // Brave draft test without saving
  await page.getByTestId("web-search-default-provider").selectOption("brave");
  await expect(page.getByTestId("web-search-brave-section")).toBeVisible();
  await page.getByTestId("web-search-brave-key-input").fill(sentinelKey);
  await page.getByTestId("web-search-test-button").click();
  await expect(page.getByTestId("web-search-test-result")).toContainText("有可用结果");
  const beforeSave = await page.evaluate(() => ({
    saveCalls: (window as any).__WEB_SEARCH_E2E__.saveCalls.length,
    draftKeyPassed: (window as any).__WEB_SEARCH_E2E__.lastTestRequest?.braveApiKey,
  }));
  expect(beforeSave.saveCalls).toBe(0);
  expect(beforeSave.draftKeyPassed).toBe(sentinelKey);

  // Save Brave key -> never stored in localStorage
  await page.getByTestId("web-search-save-button").click();
  await expect(page.getByTestId("web-search-brave-status")).toContainText("macOS Keychain");
  const localDump = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  expect(localDump).not.toContain(sentinelKey);

  // Switching default provider to Yahoo does NOT clear Brave saved status
  await page.getByTestId("web-search-default-provider").selectOption("yahoo");
  await page.getByTestId("web-search-save-button").click();
  await page.getByTestId("web-search-default-provider").selectOption("brave");
  await expect(page.getByTestId("web-search-brave-status")).toContainText("已配置");

  // SearXNG local validation + valid subpath save
  await page.getByTestId("web-search-default-provider").selectOption("searxng");
  const urlInput = page.getByTestId("web-search-searxng-url-input");
  await urlInput.fill("http://user:pass@127.0.0.1:8080/searx");
  await expect(page.getByTestId("web-search-validation-error")).toContainText("账号或密码");
  await urlInput.fill("http://127.0.0.1:8080/searx?q=1");
  await expect(page.getByTestId("web-search-validation-error")).toContainText("查询参数");
  await urlInput.fill("http://public.example.com/searx");
  await expect(page.getByTestId("web-search-validation-error")).toContainText("HTTPS");
  await urlInput.fill("http://127.0.0.1:8080/searx");
  await expect(page.getByTestId("web-search-validation-error")).toBeHidden();
  await page.getByTestId("web-search-save-button").click();
  await expect(page.getByTestId("web-search-searxng-status")).toContainText("本机 / 局域网");

  // Close settings, simulate pinned stale binding -> invalid warning & no network enable
  await page.getByTestId("settings-close").click();
  await expect(page.getByTestId("settings-dialog")).toBeHidden();
  await page.evaluate(async () => {
    const storeUrl = performance.getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
    const { useAppStore } = await import(storeUrl);
    useAppStore.getState().setWebSearchSelection({ mode: "pinned", provider: "brave", bindingRevision: "rev-old-revoked" });
    useAppStore.getState().setWebSearchEnabled(true);
  });
  await page.getByTestId("composer-web-search-toggle").click();
  await expect(page.getByTestId("composer-web-search-invalid")).toContainText("服务配置已变更");
  await expect(page.getByTestId("composer-web-search-invalid")).toContainText("前往设置修复");

  // Select Bing quick option and verify Turn snapshot -> IPC args match
  await page.getByTestId("composer-web-search-panel").getByRole("button", { name: /^Bing/ }).click();
  const ipcResult = await page.evaluate(async () => {
    const storeUrl = performance.getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
    const networkUrl = performance.getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname === "/src/lib/networkRead.ts")!.name;
    const ipcUrl = performance.getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname === "/src/lib/ipc.ts")!.name;
    const { useAppStore } = await import(storeUrl);
    const { captureNetworkReadFromState } = await import(networkUrl);
    const { webSearch } = await import(ipcUrl);
    const snapshot = captureNetworkReadFromState(useAppStore.getState());
    await webSearch("test query", snapshot.provider, snapshot.maxResults, false, snapshot);
    return { snapshot, calls: (window as any).__WEB_SEARCH_E2E__.webSearchCalls };
  });
  expect(ipcResult.snapshot).toMatchObject({ version: 2, enabled: true, provider: "bing", engines: ["bing"] });
  expect(ipcResult.calls[0]).toMatchObject({
    provider: "bing",
    maxResults: ipcResult.snapshot.maxResults,
    allowFallback: false,
    policy: { version: 2, enabled: true, provider: "bing", engines: ["bing"], maxResults: ipcResult.snapshot.maxResults },
  });
});
