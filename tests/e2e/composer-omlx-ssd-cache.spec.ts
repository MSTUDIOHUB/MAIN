import { expect, test } from "@playwright/test";

const GB = 1024 * 1024 * 1024;
const INITIAL_USED_BYTES = Math.round(18.4 * GB);
const DISK_MAX_BYTES = 92 * GB;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ({ initialUsedBytes, diskMaxBytes }) => {
      const state = {
        usedBytes: initialUsedBytes,
        diskMaxBytes,
        files: 128,
        waiting: 0,
        directory: "/Users/test/.omlx/cache",
        pauseStats: false,
        finishStats: null as null | (() => void),
        pauseDeletion: false,
        finishDeletion: null as null | (() => void),
        clearResponse: {
          status: 200,
          ok: true,
          body: JSON.stringify({ status: "ok", total_deleted: 128, distributed_ranks: 0 }),
        },
        calls: [] as Array<{
          url: string;
          method: string;
          headers: Record<string, string>;
          body: string | null;
          timeoutSecs: number | null;
        }>,
      };
      (window as any).__OMLX_CACHE_TEST__ = state;

      (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= {
        unregisterListener: () => {},
      };

      let callbackId = 1;
      const callbacks = new Map<number, unknown>();
      const internals = ((window as any).__TAURI_INTERNALS__ ??= {});
      internals.transformCallback = (callback: unknown) => {
        const id = callbackId++;
        callbacks.set(id, callback);
        return id;
      };
      internals.unregisterCallback = (id: number) => {
        callbacks.delete(Number(id));
      };
      internals.metadata ??= {
        currentWindow: { label: "main" },
        currentWebview: { label: "main" },
      };

      internals.invoke = async (cmd: string, args: any = {}) => {
        if (cmd === "plugin:event|listen") return Number(args?.handler ?? callbackId++);
        if (cmd === "plugin:event|unlisten") return null;
        if (cmd === "get_system_memory") return { total_gb: 32, available_gb: 24 };
        if (cmd === "set_workspace_root") return String(args?.path ?? "");
        if (cmd === "get_workspace_root") return "/tmp/e2e-cloud-tool-fallback";
        if (cmd === "get_chat_temp_root") return "/tmp/e2e-chat-temp";
        if (cmd === "get_all_workspace_files") return ["README.md"];
        if (
          cmd === "list_all_session_snapshots" ||
          cmd === "list_legacy_session_files" ||
          cmd === "list_project_sessions" ||
          cmd === "rebuild_project_sessions_index"
        ) {
          return [];
        }
        if (cmd === "save_project_session") return args?.session ?? {};
        if (cmd === "load_project_session") return {};
        if (cmd === "load_session") return null;
        if (cmd === "load_app_config") return null;
        if (cmd === "load_all_agent_skills") return [];
        if (cmd === "load_mcp_servers") return [];
        if (cmd === "get_web_search_service_config") {
          return {
            braveConfigured: false,
            braveSource: "none",
            searxngConfigured: false,
            searxngSource: "none",
            braveBindingRevision: "rev-0",
            searxngBindingRevision: "rev-0",
          };
        }
        if (cmd === "proxy_request" && String(args.url || "").includes("/models")) {
          return JSON.stringify({ data: [{ id: "Ornith-Test" }] });
        }
        if (cmd === "proxy_request_detailed") {
          state.calls.push({
            url: String(args.url || ""),
            method: String(args.method || ""),
            headers: args.headers || {},
            body: args.body ?? null,
            timeoutSecs: args.timeoutSecs ?? null,
          });
          if (String(args.url).includes("/admin/api/stats")) {
            const response = {
              status: 200,
              ok: true,
              body: JSON.stringify({
                active_models: {
                  models: [],
                  total_active_requests: 0,
                  total_waiting_requests: state.waiting,
                },
                runtime_cache: {
                  ssd_cache_dir: state.directory,
                  ssd_cache_unavailable: false,
                  total_num_files: state.files,
                  total_size_bytes: state.usedBytes,
                  disk_max_bytes: state.diskMaxBytes,
                },
              }),
            };
            if (state.pauseStats) {
              return new Promise(resolve => { state.finishStats = () => resolve(response); });
            }
            return response;
          }
          if (String(args.url).includes("/admin/api/ssd-cache/clear")) {
            if (state.pauseDeletion) {
              return new Promise(resolve => { state.finishDeletion = () => resolve(state.clearResponse); });
            }
            if (state.clearResponse.ok) {
              state.usedBytes = 0;
              state.files = 0;
            }
            return state.clearResponse;
          }
        }
        return null;
      };
    },
    { initialUsedBytes: INITIAL_USED_BYTES, diskMaxBytes: DISK_MAX_BYTES },
  );
});

async function configureLocalProvider(
  page: import("@playwright/test").Page,
  options: { provider: "OMLX" | "Ollama"; apiKey?: string },
) {
  await page.evaluate(() => (window as any).__CODELY_E2E__?.setActiveProfile?.("local"));
  await page.getByTestId("model-settings-button").click();
  await expect(page.getByTestId("local-provider-select")).toBeVisible();
  await page.getByTestId("local-provider-select").selectOption(options.provider);
  if (options.provider === "OMLX" && options.apiKey !== undefined) {
    await page.getByLabel("API Key").fill(options.apiKey);
  }
  await page.getByRole("button", { name: /关闭设置|Close/i }).click();
  await expect(page.getByTestId("local-provider-select")).toHaveCount(0);
}

test("Composer oMLX SSD cache popover displays usage, confirms with Escape, and clears cache", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=cloud-tool-fallback");
  await configureLocalProvider(page, { provider: "OMLX", apiKey: "omlx-main-key" });

  // Lazy load: no /admin/api requests before opening the popover
  const callsBeforeOpen = await page.evaluate(() => (window as any).__OMLX_CACHE_TEST__.calls.length);
  expect(callsBeforeOpen).toBe(0);

  const trigger = page.getByTestId("composer-local-context-usage");
  const popover = page.getByTestId("composer-local-context-tooltip");
  const usage = page.getByTestId("composer-omlx-cache-usage");
  const clearBtn = page.getByTestId("composer-omlx-clear-cache-button");

  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(popover).toBeVisible();
  await expect(popover).toHaveAttribute("role", "region");
  await expect(usage).toHaveText("18.4 / 92 GB");
  await expect(usage).toHaveAttribute("title", "128 个缓存文件");
  await expect(popover.getByTestId("composer-omlx-cache-percent")).toHaveText("20%");
  await expect(popover.getByTestId("composer-omlx-refresh-cache-button")).toHaveCount(0);
  await expect(popover.getByTestId("composer-context-estimate")).toHaveText(/^上限 [\d,]+$/);
  await expect(clearBtn).toHaveText("");
  await expect(clearBtn).toHaveAccessibleName("清空 oMLX 硬盘缓存");
  const columns = popover.locator(".composer-usage-column");
  await expect(columns).toHaveCount(2);
  expect(await columns.evaluateAll(els => els.map(el => el.clientWidth))).toEqual([133, 133]);
  await expect(clearBtn).toBeVisible();

  // First Escape cancels inline confirmation without dismissing popover
  await clearBtn.click();
  await expect(page.getByTestId("composer-omlx-clear-cache-confirm")).toBeVisible();
  await popover.locator(".composer-usage-card").screenshot({ path: testInfo.outputPath("composer-cache-confirm.png") });
  await expect(page.getByTestId("composer-omlx-clear-cache-cancel-button")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("composer-omlx-clear-cache-confirm")).toHaveCount(0);
  await expect(popover).toBeVisible();
  await expect(clearBtn).toBeFocused();

  // Second Escape closes the popover
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);

  // Reopen, capture themes, then confirm deletion
  await trigger.click();
  await expect(popover).toBeVisible();
  await expect(usage).toHaveText("18.4 / 92 GB");

  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate((mode) => (window as any).__CODELY_E2E__?.setThemeMode?.(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await popover.locator(":scope > div").screenshot({ path: testInfo.outputPath(`composer-omlx-cache-${theme}.png`) });
  }

  await clearBtn.click();
  await page.getByTestId("composer-omlx-clear-cache-confirm-button").click();
  await expect(usage).toHaveText("0 B / 92 GB");
  await expect(usage).toHaveAttribute("title", "无缓存文件");
  await expect(clearBtn).toBeDisabled();
  await expect(page.getByTestId("composer-omlx-cache-feedback")).toContainText("已清空硬盘缓存");
  await expect(page.getByTestId("composer-omlx-cache-feedback")).toContainText("128 个文件");

  const calls = await page.evaluate(() => (window as any).__OMLX_CACHE_TEST__.calls);
  const clearCall = calls.find((c: any) => c.url.includes("/admin/api/ssd-cache/clear"));
  expect(clearCall).toBeTruthy();
  expect(clearCall.url).toBe("http://127.0.0.1:8000/admin/api/ssd-cache/clear");
  expect(clearCall.method).toBe("POST");
  expect(clearCall.timeoutSecs).toBe(60);
  expect(clearCall.headers.Accept).toBe("application/json");
  expect(clearCall.headers.Authorization).toBe("Bearer omlx-main-key");
});

test("Composer oMLX SSD cache shows actionable errors for 401 and 409 busy responses", async ({ page }) => {
  await page.goto("/?e2eScenario=cloud-tool-fallback");
  await configureLocalProvider(page, { provider: "OMLX", apiKey: "sub-key" });

  await page.evaluate(() => {
    (window as any).__OMLX_CACHE_TEST__.clearResponse = {
      status: 401,
      ok: false,
      body: JSON.stringify({ detail: "Unauthorized" }),
    };
  });

  const trigger = page.getByTestId("composer-local-context-usage");
  await trigger.click();
  await expect(page.getByTestId("composer-omlx-cache-usage")).toHaveText("18.4 / 92 GB");
  await page.getByTestId("composer-omlx-clear-cache-button").click();
  await page.getByTestId("composer-omlx-clear-cache-confirm-button").click();
  await expect(page.getByTestId("composer-omlx-cache-feedback")).toContainText("主 API Key");

  await page.evaluate(() => {
    (window as any).__OMLX_CACHE_TEST__.clearResponse = {
      status: 409,
      ok: false,
      body: JSON.stringify({ detail: "Model is busy; wait for active requests to finish" }),
    };
  });
  await page.getByTestId("composer-omlx-clear-cache-button").click();
  await page.getByTestId("composer-omlx-clear-cache-confirm-button").click();
  await expect(page.getByTestId("composer-omlx-cache-feedback")).toContainText("Model is busy");
});

test("Composer hides oMLX SSD cache section for non-OMLX local providers and cloud profile", async ({ page }) => {
  await page.goto("/?e2eScenario=cloud-tool-fallback");

  // Cloud profile
  const cloudTrigger = page.getByTestId("composer-cloud-usage-trigger");
  await cloudTrigger.click();
  await expect(page.getByTestId("composer-omlx-clear-cache-button")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.mouse.move(0, 0);

  // Local Ollama profile
  await configureLocalProvider(page, { provider: "Ollama" });
  const localTrigger = page.getByTestId("composer-local-context-usage");
  await localTrigger.click();
  await expect(page.getByTestId("composer-local-context-tooltip")).toBeVisible();
  await expect(page.getByTestId("composer-omlx-clear-cache-button")).toHaveCount(0);

  const calls = await page.evaluate(() => (window as any).__OMLX_CACHE_TEST__.calls);
  expect(calls.length).toBe(0);
});

test("Composer context/oMLX cache popover stays above live Execution Capsule", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await page.goto("/?e2eScenario=capsule-model-explanation");

  const capsule = page.getByTestId("agent-explanation-capsule");
  await expect(capsule).toBeVisible();

  const trigger = page.getByTestId("composer-local-context-usage");
  if ((await trigger.count()) === 0) {
    await page.evaluate(() => (window as any).__CODELY_E2E__?.setActiveProfile?.("local"));
  }
  await expect(trigger).toBeVisible();

  const inputShell = page.getByTestId("composer-input-shell");
  const getStackZIndexes = async () =>
    inputShell.evaluate((el) => ({
      shell: getComputedStyle(el).zIndex,
      overlay: getComputedStyle(el.parentElement!.parentElement!).zIndex,
    }));

  expect(await getStackZIndexes()).toEqual({ shell: "20", overlay: "20" });

  await trigger.click();
  const popover = page.getByTestId("composer-local-context-tooltip");
  await expect(popover).toBeVisible();
  expect(await getStackZIndexes()).toEqual({ shell: "50", overlay: "50" });

  const hitCheck = await page.evaluate(() => {
    const card = document.querySelector('[data-testid="composer-local-context-tooltip"] > div');
    const capsuleEl = document.querySelector('[data-testid="agent-explanation-capsule"]');
    const tooltipRoot = document.querySelector('[data-testid="composer-local-context-tooltip"]');
    if (!card || !capsuleEl || !tooltipRoot) return { ok: false, reason: "missing-elements" };
    const a = card.getBoundingClientRect();
    const b = capsuleEl.getBoundingClientRect();
    const left = Math.max(a.left, b.left);
    const right = Math.min(a.right, b.right);
    const top = Math.max(a.top, b.top);
    const bottom = Math.min(a.bottom, b.bottom);
    if (right <= left || bottom <= top) {
      return { ok: false, reason: "no-overlap", card: a.toJSON(), capsule: b.toJSON() };
    }
    const cx = (left + right) / 2;
    const cy = (top + bottom) / 2;
    const hit = document.elementFromPoint(cx, cy);
    return {
      ok: Boolean(hit && tooltipRoot.contains(hit)),
      insideCapsule: Boolean(hit && capsuleEl.contains(hit)),
      hitTag: hit?.tagName || null,
      hitTestId: (hit as HTMLElement | null)?.closest("[data-testid]")?.getAttribute("data-testid") || null,
    };
  });
  expect(hitCheck).toMatchObject({ ok: true, insideCapsule: false });

  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  expect(await getStackZIndexes()).toEqual({ shell: "20", overlay: "20" });
});

test("cache deletion is scoped to the confirmed connection and rechecks the scheduler", async ({ page }) => {
  await page.goto("/?e2eScenario=cloud-tool-fallback");
  // Capture the loaded Vite module before the mock clock replaces performance.
  const storeUrl = await page.evaluate(() => performance.getEntriesByType("resource")
    .find(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name);
  await page.clock.install();
  await configureLocalProvider(page, { provider: "OMLX", apiKey: "first" });
  await page.getByTestId("composer-local-context-usage").click();
  const clear = page.getByTestId("composer-omlx-clear-cache-button");
  const confirm = page.getByTestId("composer-omlx-clear-cache-confirm-button");
  const feedback = page.getByTestId("composer-omlx-cache-feedback");
  const change = async (patch: { apiKey?: string; endpoint?: string }) => page.evaluate(async ({ local, storeUrl }) => {
    const { useAppStore } = await import(storeUrl);
    useAppStore.getState().setConfig((c: any) => ({ ...c, local: { ...c.local, ...local } }));
  }, { local: patch, storeUrl });
  const deletions = () => page.evaluate(() => (window as any).__OMLX_CACHE_TEST__.calls.filter((call: any) => call.method === "POST").length);
  await clear.click();
  await expect(confirm).toBeVisible();
  await change({ apiKey: "second" });
  await expect(confirm).toHaveCount(0);
  await clear.click();
  await page.evaluate(() => { (window as any).__OMLX_CACHE_TEST__.waiting = 1; });
  await confirm.click();
  await expect(feedback).toContainText("正忙");
  expect(await deletions()).toBe(0);
  await page.evaluate(() => {
    const mock = (window as any).__OMLX_CACHE_TEST__;
    mock.waiting = 0;
    mock.pauseDeletion = true;
  });
  await expect(clear).toBeDisabled();
  await page.clock.fastForward(5_000);
  await expect(clear).toBeEnabled();
  await clear.click();
  await confirm.click();
  await expect.poll(deletions).toBe(1);
  const reads = () => page.evaluate(() => (window as any).__OMLX_CACHE_TEST__.calls.length);
  const beforeWait = await reads();
  await page.clock.fastForward(10_000);
  expect(await reads()).toBe(beforeWait);
  await change({ endpoint: "http://127.0.0.1:8701/v1" });
  await expect(clear).toBeEnabled();
  await page.evaluate(() => (window as any).__OMLX_CACHE_TEST__.finishDeletion());
  await expect(page.getByTestId("composer-omlx-cache-usage")).toHaveText("18.4 / 92 GB");
  await expect(feedback).toHaveCount(0);
  expect(await deletions()).toBe(1);
});

test("oMLX reads on open and every five seconds only while open, including busy-to-idle recovery", async ({ page }) => {
  const start = new Date("2026-01-01T00:00:00Z");
  await page.clock.install({ time: start });
  await page.goto("/?e2eScenario=cloud-tool-fallback");
  await configureLocalProvider(page, { provider: "OMLX" });
  const trigger = page.getByTestId("composer-local-context-usage");
  const usage = page.getByTestId("composer-omlx-cache-usage");
  const clear = page.getByTestId("composer-omlx-clear-cache-button");
  const calls = () => page.evaluate(() => (window as any).__OMLX_CACHE_TEST__.calls.length);
  await page.clock.pauseAt(new Date(start.getTime() + 60_000));
  expect(await calls()).toBe(0);
  await trigger.focus();
  await expect(usage).toHaveText("18.4 / 92 GB");
  expect(await calls()).toBe(1);
  await page.evaluate(() => {
    const state = (window as any).__OMLX_CACHE_TEST__;
    state.waiting = 1;
    state.usedBytes = 23 * 1024 ** 3;
  });
  await page.clock.fastForward(4_999);
  expect(await calls()).toBe(1);
  await page.clock.fastForward(1);
  await expect(usage).toHaveText("23 / 92 GB");
  await expect(clear).toBeDisabled();
  expect(await calls()).toBe(2);

  await page.evaluate(() => { (window as any).__OMLX_CACHE_TEST__.waiting = 0; });
  await page.clock.fastForward(5_000);
  await expect(clear).toBeEnabled();
  expect(await calls()).toBe(3);
  await page.keyboard.press("Escape");
  await expect(usage).toHaveCount(0);
  await page.clock.fastForward(15_000);
  expect(await calls()).toBe(3);

  await trigger.click();
  await expect(usage).toBeVisible();
  expect(await calls()).toBe(4);
  await page.evaluate(() => (window as any).__CODELY_E2E__.setActiveProfile("cloud"));
  await expect(usage).toHaveCount(0);
  await page.clock.fastForward(10_000);
  expect(await calls()).toBe(4);
});

test("oMLX polls do not overlap, change a confirmed target, or update a reopened popover", async ({ page }) => {
  await page.clock.install();
  await page.goto("/?e2eScenario=cloud-tool-fallback");
  await configureLocalProvider(page, { provider: "OMLX" });
  const trigger = page.getByTestId("composer-local-context-usage");
  const usage = page.getByTestId("composer-omlx-cache-usage");
  const confirm = page.getByTestId("composer-omlx-clear-cache-confirm-button");
  await trigger.click();
  await page.getByTestId("composer-omlx-clear-cache-button").click();
  await page.evaluate(() => { (window as any).__OMLX_CACHE_TEST__.directory = "/other-cache"; });
  await page.clock.fastForward(5_000);
  await expect(confirm).toBeDisabled();
  await expect(page.getByTestId("composer-omlx-clear-cache-confirm")).toContainText("缓存目录已变化");
  await page.keyboard.press("Escape");
  await expect(usage).toHaveText("18.4 / 92 GB");

  await page.evaluate(() => { (window as any).__OMLX_CACHE_TEST__.pauseStats = true; });
  await page.clock.fastForward(5_000);
  const calls = () => page.evaluate(() => (window as any).__OMLX_CACHE_TEST__.calls.length);
  const inFlight = await calls();
  await page.clock.fastForward(5_000);
  expect(await calls()).toBe(inFlight);
  await page.keyboard.press("Escape");
  await expect(usage).toHaveCount(0);
  await page.evaluate(() => {
    const state = (window as any).__OMLX_CACHE_TEST__;
    state.pauseStats = false;
    state.usedBytes = 512 * 1024 ** 2;
  });
  await trigger.click();
  await expect(usage).toHaveText("512 MB / 92 GB");
  await page.evaluate(() => (window as any).__OMLX_CACHE_TEST__.finishStats());
  await expect(usage).toHaveText("512 MB / 92 GB");
  expect(await page.evaluate(() => (window as any).__OMLX_CACHE_TEST__.calls.every((c: any) => c.method === "GET"))).toBe(true);
});

test("both usage meters align with a six-digit context limit in English and Chinese", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=cloud-tool-fallback");
  await configureLocalProvider(page, { provider: "OMLX" });
  const trigger = page.getByTestId("composer-local-context-usage");
  const card = page.getByTestId("composer-local-context-tooltip").locator(".composer-usage-card");
  for (const language of ["zh", "en"]) {
    await page.evaluate(async language => {
      const url = performance.getEntriesByType("resource").find(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
      const { useAppStore } = await import(url);
      const { config } = useAppStore.getState();
      (window as any).__OMLX_CACHE_TEST__.usedBytes = Math.round(31.1 * 1024 ** 3);
      useAppStore.setState({
        config: { ...config, language, local: { ...config.local, contextLimit: 131072 } },
        agentMessages: [{ role: "user", content: "x".repeat((49152 - 10) * 2.5) }],
      });
    }, language);
    await trigger.hover();
    await expect(card.getByTestId("composer-context-estimate")).toHaveText(language === "en" ? "Limit 131,072" : "上限 131,072");
    await expect(card.getByTestId("composer-local-context-percent")).toHaveText("37.5%");
    await expect(card.getByTestId("composer-omlx-cache-percent")).toHaveText("33.8%");
    await expect(card).not.toContainText("49,152");
    await card.screenshot({ path: testInfo.outputPath(`composer-context-${language}.png`), animations: "disabled" });
    const bars = await card.locator(".composer-usage-bar").evaluateAll(nodes => nodes.map(node => {
      const { top, width } = node.getBoundingClientRect();
      return { top, width };
    }));
    expect(bars).toHaveLength(2);
    expect(bars[0]).toEqual(bars[1]);
    await page.mouse.move(0, 0);
    await expect(card).toHaveCount(0);
  }
});
