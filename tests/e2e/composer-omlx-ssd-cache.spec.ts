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
            return {
              status: 200,
              ok: true,
              body: JSON.stringify({
                active_models: {
                  models: [],
                  total_active_requests: 0,
                  total_waiting_requests: state.waiting,
                },
                runtime_cache: {
                  ssd_cache_dir: "/Users/test/.omlx/cache",
                  ssd_cache_unavailable: false,
                  total_num_files: state.files,
                  total_size_bytes: state.usedBytes,
                  disk_max_bytes: state.diskMaxBytes,
                },
              }),
            };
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
  const meta = page.getByTestId("composer-omlx-cache-meta");
  const clearBtn = page.getByTestId("composer-omlx-clear-cache-button");

  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(popover).toBeVisible();
  await expect(popover).toHaveAttribute("role", "region");
  await expect(usage).toHaveText("18.4 GB / 92 GB");
  await expect(meta).toHaveText("128 个缓存文件");
  await expect(clearBtn).toBeVisible();

  // First Escape cancels inline confirmation without dismissing popover
  await clearBtn.click();
  await expect(page.getByTestId("composer-omlx-clear-cache-confirm")).toBeVisible();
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
  await expect(usage).toHaveText("18.4 GB / 92 GB");

  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate((mode) => (window as any).__CODELY_E2E__?.setThemeMode?.(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await popover.locator(":scope > div").screenshot({ path: testInfo.outputPath(`composer-omlx-cache-${theme}.png`) });
  }

  await clearBtn.click();
  await page.getByTestId("composer-omlx-clear-cache-confirm-button").click();
  await expect(usage).toHaveText("0 B / 92 GB");
  await expect(meta).toHaveText("当前无硬盘缓存");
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
  await expect(page.getByTestId("composer-omlx-cache-usage")).toHaveText("18.4 GB / 92 GB");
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
  await configureLocalProvider(page, { provider: "OMLX", apiKey: "first" });
  await page.getByTestId("composer-local-context-usage").click();
  const clear = page.getByTestId("composer-omlx-clear-cache-button");
  const confirm = page.getByTestId("composer-omlx-clear-cache-confirm-button");
  const feedback = page.getByTestId("composer-omlx-cache-feedback");
  const change = async (patch: { apiKey?: string; endpoint?: string }) => page.evaluate(async local => {
    const url = performance.getEntriesByType("resource").find(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
    const { useAppStore } = await import(url);
    useAppStore.getState().setConfig((c: any) => ({ ...c, local: { ...c.local, ...local } }));
  }, patch);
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
  await page.getByTestId("composer-omlx-refresh-cache-button").click();
  await clear.click();
  await confirm.click();
  await expect.poll(deletions).toBe(1);
  await change({ endpoint: "http://127.0.0.1:8701/v1" });
  await expect(clear).toBeEnabled();
  await page.evaluate(() => (window as any).__OMLX_CACHE_TEST__.finishDeletion());
  await expect(page.getByTestId("composer-omlx-cache-usage")).toHaveText("18.4 GB / 92 GB");
  await expect(feedback).toHaveCount(0);
  expect(await deletions()).toBe(1);
});
