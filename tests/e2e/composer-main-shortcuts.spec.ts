import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!window.sessionStorage.getItem("__CODELY_E2E_STORAGE_RESET__")) {
      window.localStorage.clear();
      window.sessionStorage.setItem("__CODELY_E2E_STORAGE_RESET__", "1");
    }
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener: () => {} };
    const internals = ((window as any).__TAURI_INTERNALS__ ??= {});
    internals.metadata ??= {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" },
    };
    const admission = ((window as any).__WORKSPACE_ADMISSION_E2E__ ??= {
      savedSessions: [] as unknown[],
      failNextSave: false,
    });
    internals.invoke = async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "plugin:event|listen") return 1;
      if (cmd === "plugin:event|unlisten") return null;
      if (cmd === "get_system_memory") return { total_gb: 32, available_gb: 24 };
      if (cmd === "save_project_session") {
        if (admission.failNextSave) {
          admission.failNextSave = false;
          throw new Error("forced workspace admission save failure");
        }
        admission.savedSessions.push(args?.session ?? null);
        return args?.session ?? null;
      }
      if (["list_project_sessions", "list_all_session_snapshots", "list_legacy_session_files"].includes(cmd)) return [];
      if (cmd === "cleanup_legacy_image_studio_outputs") return { removedDirectories: 0 };
      if (cmd === "finalize_legacy_session_import") return 0;
      if (cmd === "proxy_request") {
        const url = String(args?.url ?? "");
        const method = String(args?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.includes("/models/status")) {
          return JSON.stringify({
            models: [
              {
                id: "Muse-Glimmer-1.5-30B-oQ4e",
                config_model_type: "muse_glimmer",
                thinking_default: null,
                reasoning_efforts: ["low", "medium", "high", "xhigh"],
                reasoning_levels: ["low", "medium", "high", "xhigh"],
              },
              {
                id: "Qwen4-35B-A3B-oQ4e-mtp",
                config_model_type: "qwen4_moe",
                thinking_default: true,
                reasoning_efforts: null,
                reasoning_levels: ["off", "low", "high", "xhigh"],
              },
            ],
          });
        }
        if (method === "GET" && url.includes("/models")) {
          return JSON.stringify({ data: [{ id: "Muse-Glimmer-1.5-30B-oQ4e" }] });
        }
      }
      return null;
    };
  });
});

test("session permissions require separate confirmation for Full Access and allow both downgrades", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  const trigger = page.getByTestId("composer-auto-review-toggle");
  const standard = page.getByTestId("composer-permissions-default");
  const auto = page.getByTestId("composer-permissions-auto");
  const full = page.getByTestId("composer-permissions-full");
  const panel = page.getByRole("dialog", { name: "会话权限" });
  const permissions = () => page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const { autoApproveTools, fullAccess } = useAppStore.getState();
    return { autoApproveTools, fullAccess };
  });

  await expect(page.getByTestId("composer-permissions").getByRole("button")).toHaveCount(1);
  await expect(page.getByTestId("composer-permissions-trigger")).toHaveCount(0);
  await trigger.press("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  expect(await permissions()).toEqual({ autoApproveTools: false, fullAccess: false });
  await expect(standard).toBeFocused();
  await expect(standard).toHaveAttribute("aria-pressed", "true");
  await expect(panel).toContainText("桌面控制和破坏性操作每次单独审批");
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.click();
  page.once("dialog", async dialog => {
    expect(dialog.message()).toMatch(/完全访问.*系统权限.*删除.*每次单独审批/s);
    await dialog.dismiss();
  });
  await full.click();
  await expect(panel).toBeHidden();
  expect(await permissions()).toEqual({ autoApproveTools: false, fullAccess: false });

  await trigger.click();
  page.once("dialog", dialog => dialog.accept());
  await auto.click();
  await expect(trigger).toHaveAttribute("aria-pressed", "true");
  expect(await permissions()).toEqual({ autoApproveTools: true, fullAccess: false });
  await trigger.click();
  page.once("dialog", async dialog => {
    expect(dialog.message()).toContain("完全访问");
    await dialog.accept();
  });
  await full.click();
  await expect(trigger).toHaveText("完全访问");
  expect(await permissions()).toEqual({ autoApproveTools: true, fullAccess: true });

  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await trigger.click();
    await expect(full).toHaveAttribute("aria-pressed", "true");
    await expect(full).toBeFocused();
    await auto.hover();
    await panel.screenshot({ path: testInfo.outputPath(`permissions-${theme}.png`) });
    await page.keyboard.press("Escape");
    await page.getByTestId("composer-input-toolbar").screenshot({ path: testInfo.outputPath(`toolbar-${theme}.png`) });
  }
  await trigger.click();
  await auto.click();
  expect(await permissions()).toEqual({ autoApproveTools: true, fullAccess: false });
  await trigger.click();
  await standard.click();
  expect(await permissions()).toEqual({ autoApproveTools: false, fullAccess: false });
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    useAppStore.getState().setConfig(config => ({ ...config, language: "en" }));
  });
  await trigger.click();
  await expect(full).toContainText("Full Access");
  page.once("dialog", async dialog => {
    expect(dialog.message()).toContain("system permissions");
    await dialog.accept();
  });
  await full.click();
  await expect(trigger).toHaveText("Full Access");
  await trigger.click();
  await standard.click();
  expect(await permissions()).toEqual({ autoApproveTools: false, fullAccess: false });
});

test("Full Access follows the first draft into its new session without being persisted", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  const trigger = page.getByTestId("composer-auto-review-toggle");
  await trigger.click();
  page.once("dialog", dialog => dialog.accept());
  await page.getByTestId("composer-permissions-full").click();
  await expect(trigger).toHaveText("完全访问");
  await page.getByTestId("composer-textarea").fill("列出缓存目录的大小");
  await page.getByTestId("composer-send-button").click();
  await expect.poll(() => page.evaluate(() => {
    const sessions = (window as any).__WORKSPACE_ADMISSION_E2E__.savedSessions;
    return sessions.some((session: any) => session.runtimeSnapshot?.workspaceTurnQueue?.entries?.length);
  })).toBe(true);
  await expect(trigger).toHaveText("完全访问");
  expect(await page.evaluate(() => (window as any).__WORKSPACE_ADMISSION_E2E__.savedSessions
    .some((session: any) => session.runtimeSnapshot?.fullAccess === true))).toBe(false);
});

test("Full Access is unavailable during runs and rejects a late dialog from an earlier session epoch", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-running-guidance");
  const trigger = page.getByTestId("composer-auto-review-toggle");
  const full = page.getByTestId("composer-permissions-full");
  await trigger.click();
  await expect(full).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    (window as any).__CODELY_E2E__.clearModelRuntimeLock();
    // Simulate a native confirmation that completes after the owner has changed.
    (window as any).isTauri = true;
    const tauri = (window as any).__TAURI_INTERNALS__;
    const invoke = tauri.invoke;
    tauri.invoke = (cmd: string, args: unknown) => cmd === "plugin:dialog|message"
      ? new Promise(resolve => { (window as any).__RESOLVE_ACCESS__ = resolve; })
      : invoke(cmd, args);
  });
  await trigger.click();
  await expect(full).toBeEnabled();
  await full.click();
  await expect.poll(() => page.evaluate(() => !!(window as any).__RESOLVE_ACCESS__)).toBe(true);
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const { currentWorkspace, sessionsByWorkspace } = useAppStore.getState();
    useAppStore.setState({
      sessionsByWorkspace: {
        ...sessionsByWorkspace,
        [currentWorkspace]: sessionsByWorkspace[currentWorkspace].map(session => ({ ...session, planLifecycleEpoch: "replacement" })),
      },
    });
    (window as any).__RESOLVE_ACCESS__("OK");
  });
  await expect(trigger).toHaveAttribute("aria-label", "会话权限 · 默认");
});

test("global chat offers Full Access separately from Auto Review and discloses its working directory", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  await page.getByTitle("新建聊天", { exact: true }).click();
  const trigger = page.getByTestId("composer-auto-review-toggle");
  const panel = page.getByRole("dialog", { name: "会话权限" });
  const full = page.getByTestId("composer-permissions-full");
  await expect(trigger).toHaveAttribute("aria-label", "会话权限 · 默认");
  await trigger.click();
  page.once("dialog", async dialog => {
    expect(dialog.message()).toContain("仍需单独开启完全访问");
    await dialog.accept();
  });
  await page.getByTestId("composer-permissions-auto").click();
  await expect(trigger).toHaveAttribute("aria-label", "会话权限 · 自动审查");
  await trigger.click();
  page.once("dialog", async dialog => {
    expect(dialog.message()).toContain("本会话的临时目录");
    await dialog.dismiss();
  });
  await full.click();
  await expect(trigger).toHaveAttribute("aria-label", "会话权限 · 自动审查");
  await trigger.click();
  page.once("dialog", dialog => dialog.accept());
  await full.click();
  await expect(trigger).toHaveText("完全访问");
  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await trigger.click();
    await expect(panel).toContainText("命令默认在本会话的临时目录运行");
    await expect(full).toHaveAttribute("aria-pressed", "true");
    await panel.screenshot({ path: testInfo.outputPath(`global-permissions-${theme}.png`) });
    await page.keyboard.press("Escape");
  }
  await page.getByTitle("新建聊天", { exact: true }).click();
  await expect(trigger).toHaveAttribute("aria-label", "会话权限 · 默认");
});

test("the Web Search panel uses a switch while its compact toolbar entrance remains a button", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  const toolbar = page.getByTestId("composer-web-search-toggle");
  if (await toolbar.getAttribute("aria-pressed") === "true") await toolbar.click();
  await toolbar.click();
  const enabled = page.getByRole("switch", { name: "网络搜索", exact: true });
  await expect(enabled).toHaveAttribute("aria-checked", "true");
  await enabled.press("Space");
  await expect(enabled).toHaveCount(0);
  await expect(toolbar).toHaveAttribute("aria-pressed", "false");
  await toolbar.click();
  await expect(page.getByRole("switch", { name: "网络搜索", exact: true })).toHaveAttribute("aria-checked", "true");
});

for (const theme of ["light", "dark", "black"] as const) {
  test(`the compact web search panel puts its switch above the provider list (${theme})`, async ({ page }, testInfo) => {
    await page.goto("/?e2eScenario=composer-main-shortcuts");
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const toolbar = page.getByTestId("composer-web-search-toggle");
    await toolbar.click();
    await expect(toolbar).toHaveAttribute("title", "网络搜索已开启: Yahoo（最多 5 条）");
    const panel = page.getByTestId("composer-web-search-panel");
    const followDefault = panel.getByRole("button", { name: /^跟随默认/ });
    const yahoo = panel.getByRole("button", { name: /^Yahoo/ });
    const quark = panel.getByRole("button", { name: /^夸克/ });
    const toggle = panel.getByRole("switch", { name: "网络搜索" });
    await expect(panel.getByText("网络搜索", { exact: true })).toHaveCount(1);
    await expect(panel).not.toContainText(/免费|free/i);
    await expect(followDefault).toHaveAttribute("aria-pressed", "true");
    await expect(quark).toBeVisible();
    await expect(panel.getByRole("button", { name: /^DuckDuckGo/ })).toBeVisible();
    await expect(panel.getByRole("button", { name: /^管理搜索设置$/ })).toBeVisible();
    expect((await panel.boundingBox())?.width).toBeLessThan(300);
    expect((await toggle.boundingBox())?.y).toBeLessThan((await yahoo.boundingBox())?.y ?? 0);
    await panel.screenshot({ path: testInfo.outputPath(`web-providers-${theme}.png`) });
    await quark.click();
    await expect(toolbar).toHaveAttribute("title", "网络搜索已开启: 夸克（最多 5 条）");
    await expect(toolbar).toHaveAttribute("aria-pressed", "true");
  });
}

test("the file picker counts every match before limiting the visible results", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  const input = page.getByTestId("composer-textarea");
  await expect(input).toBeVisible();
  await page.evaluate(() => {
    const ipc = (window as any).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    const files = ["README.md", ...Array.from({ length: 25 }, (_, i) => `hero_${i}.png`)];
    ipc.invoke = async (cmd: string, args: unknown) => cmd === "list_directory"
      ? files.map(name => ({ name, is_dir: false }))
      : invoke(cmd, args);
  });
  const menu = page.getByTestId("file-picker-menu");
  await input.fill("@hero");
  await expect(menu.getByRole("button")).toHaveCount(20);
  await expect(menu).toContainText("匹配 25 个文件");
  await input.fill("@hero_23");
  await expect(menu).toContainText("匹配 1 个文件");
  await input.fill("@hero_99");
  await expect(menu).toContainText("匹配 0 个文件");
  await expect(menu.getByRole("status")).toHaveText("无匹配文件");
  await input.fill("@");
  await expect(menu).toContainText("共 26 个文件");
});

test("the file picker keeps names readable and selects the right path in a narrow composer", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  const input = page.getByTestId("composer-textarea");
  await expect(input).toBeVisible();
  const folder = "art/fantasy-heroes/master/characters/sprites/portraits";
  const longName = "knight_attack_foreground_colour_spritesheet_front_003.png";
  await page.evaluate(({ folder, longName }) => {
    const ipc = (window as any).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    const root = (window as any).__CODELY_E2E__.getSnapshot().currentWorkspace;
    ipc.invoke = async (command: string, args: { path: string }) => {
      if (command !== "list_directory") return invoke(command, args);
      const relative = args.path.slice(root.length + 1);
      if (relative === folder) return ["knight", "medic"].map(name => ({ name, is_dir: true }));
      if (relative === folder + "/medic") return [{ name: "portrait.png", is_dir: false }];
      if (relative === folder + "/knight") {
        return ["portrait.png", longName, ...Array.from({ length: 8 }, (_, i) => `walk_${i}.png`)]
          .map(name => ({ name, is_dir: false }));
      }
      return [{ name: folder.slice(relative ? relative.length + 1 : 0).split("/")[0], is_dir: true }];
    };
  }, { folder, longName });

  await input.fill("检查 @hero");
  const menu = page.getByTestId("file-picker-menu");
  const files = menu.getByRole("button");
  await expect(files).toHaveCount(11);
  await expect(menu).not.toContainText(/导航|↵|Esc/);
  await expect(menu).toBeInViewport({ ratio: 1 });
  await expect(menu.getByText("portrait.png", { exact: true })).toHaveCount(2);
  const first = files.first();
  await expect(first).toHaveAttribute("title", `${folder}/knight/portrait.png`);
  const name = first.getByText("portrait.png", { exact: true });
  const directory = first.getByText(`${folder}/knight/`, { exact: true });
  expect((await directory.boundingBox())!.y).toBeGreaterThan((await name.boundingBox())!.y);
  expect(await menu.getByText(longName, { exact: true }).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await menu.screenshot({ path: testInfo.outputPath("file-picker-narrow.png") });

  for (let i = 0; i < 10; i++) await input.press("ArrowDown");
  await expect(files.last()).toHaveAttribute("aria-current", "true");
  await expect(files.last()).toBeInViewport({ ratio: 0.99 });
  await input.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(input).toHaveValue("检查 ");
  await expect(page.getByTitle(`/tmp/e2e-composer-main-shortcuts/${folder}/medic/portrait.png`)).toBeVisible();
});

test("composer keeps a two-line minimum height and grows until it scrolls", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");

  const textarea = page.getByTestId("composer-textarea");
  await expect(textarea).toHaveAttribute("placeholder", "输入需求，/ 选择可视化、计划或规则，# 选择资料...");

  const initialBox = await textarea.boundingBox();
  const lineHeight = await textarea.evaluate(node => parseFloat(getComputedStyle(node).lineHeight));
  expect(initialBox?.height ?? 0).toBeGreaterThanOrEqual(lineHeight * 2);
  expect(initialBox?.height ?? Infinity).toBeLessThanOrEqual(lineHeight * 2 + 18);

  await textarea.fill("第一行\n第二行\n第三行\n第四行");
  const grownBox = await textarea.boundingBox();
  expect(grownBox?.height ?? 0).toBeGreaterThan(initialBox?.height ?? 0);

  await textarea.fill(Array.from({ length: 80 }, (_, index) => `第 ${index + 1} 行内容`).join("\n"));
  const longMetrics = await textarea.evaluate((node: HTMLTextAreaElement) => ({
    clientHeight: node.clientHeight,
    scrollHeight: node.scrollHeight,
    overflowY: getComputedStyle(node).overflowY,
  }));
  expect(longMetrics.scrollHeight).toBeGreaterThan(longMetrics.clientHeight);
  expect(longMetrics.overflowY).toBe("auto");

  await textarea.fill("");
  const emptyAgainBox = await textarea.boundingBox();
  expect(emptyAgainBox?.height ?? 0).toBeGreaterThanOrEqual(initialBox?.height ?? 0);
});

test("composer follows viewport height and wrapping without a resize loop", async ({ page }) => {
  const resizeErrors: string[] = [];
  page.on("pageerror", e => { if (e.message.includes("ResizeObserver")) resizeErrors.push(e.message); });
  await page.setViewportSize({ width: 1800, height: 480 });
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  const input = page.getByTestId("composer-textarea");
  await input.fill("Long wrapped paragraph 多行检查 ".repeat(130));
  const measurements = () => input.evaluate(node => ({
    width: node.clientWidth, height: node.clientHeight, cap: Math.round(parseFloat(getComputedStyle(node).maxHeight)),
  }));
  const short = await measurements();
  expect(short.height).toBe(short.cap);
  await page.setViewportSize({ width: 1800, height: 900 });
  await expect.poll(async () => (await measurements()).height).toBeGreaterThan(short.height);
  const tall = await measurements();
  expect(tall.height).toBe(tall.cap);
  await input.fill("Reflow with width 宽度 ".repeat(30));
  const wide = await measurements();
  // Both wide viewports fit the capped column. Wrapping starts below its limit.
  await page.setViewportSize({ width: 1180, height: 900 });
  await expect.poll(measurements).toEqual(wide);
  await page.setViewportSize({ width: 850, height: 900 });
  await expect.poll(async () => (await measurements()).width).toBeLessThan(wide.width);
  await expect.poll(async () => (await measurements()).height).toBeGreaterThan(wide.height);
  await page.setViewportSize({ width: 1800, height: 900 });
  await expect.poll(measurements).toEqual(wide);
  expect(resizeErrors).toEqual([]);
});

test("first workspace Composer admission renders one titled Turn that owns its user block", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");

  const prompt = "检查首回合标题、消息归属与持久化收据";
  await page.getByTestId("composer-textarea").fill(prompt);
  await page.getByTestId("composer-send-button").click();

  await expect.poll(async () => page.evaluate((expectedPrompt) => {
    const savedSessions = (window as any).__WORKSPACE_ADMISSION_E2E__?.savedSessions || [];
    for (const session of [...savedSessions].reverse()) {
      const snapshot = session?.runtimeSnapshot;
      const turn = (snapshot?.conversationTurns || []).find(
        (candidate: any) => candidate?.userPrompt === expectedPrompt,
      );
      if (!turn) continue;
      const ledgerEntry = (snapshot?.workspaceInstructionLedger || []).find(
        (entry: any) => entry?.receipt?.turnId === turn.id,
      );
      const userBlockId = ledgerEntry?.receipt?.userBlockId ?? null;
      const userBlock = (snapshot?.taskFlow || []).find(
        (block: any) => block?.id === userBlockId && block?.type === "user",
      );
      return {
        turnId: turn.id,
        title: turn.title,
        userBlockId,
        turnOwnsUserBlock: turn.blockIds?.includes(userBlockId) === true,
        userBlockTurnId: userBlock?.turnId ?? null,
      };
    }
    return null;
  }, prompt)).toMatchObject({
    turnId: expect.any(String),
    title: expect.stringMatching(/\S/),
    userBlockId: expect.any(Number),
    turnOwnsUserBlock: true,
    userBlockTurnId: expect.any(String),
  });

  const ownership = await page.evaluate((expectedPrompt) => {
    const savedSessions = (window as any).__WORKSPACE_ADMISSION_E2E__?.savedSessions || [];
    for (const session of [...savedSessions].reverse()) {
      const turn = (session?.runtimeSnapshot?.conversationTurns || []).find(
        (candidate: any) => candidate?.userPrompt === expectedPrompt,
      );
      if (turn) return { turnId: turn.id, title: turn.title };
    }
    return null;
  }, prompt);
  expect(ownership).not.toBeNull();

  const turnSection = page.locator(`section[data-turn-id='${ownership!.turnId}']`);
  await expect(page.locator("section[data-turn-id]")).toHaveCount(1);
  await expect(turnSection).toHaveCount(1);
  await expect(turnSection.getByTestId("turn-state-anchor")).toContainText(ownership!.title);
  await expect(turnSection.getByTestId("user-message-content")).toHaveText(prompt);
});

test("MAIN shortcut menu works from a leading slash before existing content", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");

  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill("先处理这个需求");
  await textarea.evaluate((node: HTMLTextAreaElement) => {
    node.focus();
    node.selectionStart = 0;
    node.selectionEnd = 0;
  });
  await page.keyboard.type("/");

  await expect(page.getByText("MAIN 快捷入口").first()).toBeVisible();
  await expect(page.getByTestId("main-shortcut-item-plan")).toBeVisible();
  await expect(page.getByTestId("main-shortcut-item-execute")).toHaveCount(0);
});

test("MAIN shortcut order, keyboard selection, and labels stay aligned", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");

  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill("/");

  const shortcutIds = await page
    .locator("[data-testid^='main-shortcut-item-']")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid")));
  expect(shortcutIds).toEqual(["main-shortcut-item-plan", "main-shortcut-item-grill-me", "main-shortcut-item-rules",
    "main-shortcut-item-visualize"]);

  await page.keyboard.press("Enter");

  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().lockedComposerIntent ?? null),
    )
    .toBe("plan");
  await expect(textarea).toHaveValue("");
});

test("typing visualize turns the leading command into a removable mode chip", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  const textarea = page.getByTestId("composer-textarea");
  const chip = page.getByTestId("composer-mode-chip-visualize");
  await textarea.fill("/可视化");
  await expect(chip).toHaveText("可视化");
  await expect(textarea).toHaveValue("");
  await expect(page.locator("#main-slash-command-menu")).toHaveCount(0);
  await expect(page.getByTestId("composer-send-button")).toBeDisabled();
  await textarea.press("Enter");
  await expect(chip).toBeVisible();
  await page.keyboard.insertText(" 绘制出以下的界面\n引用画布");
  await expect(textarea).toHaveValue("绘制出以下的界面\n引用画布");

  await textarea.hover();
  await expect(chip.locator("svg")).toBeHidden();
  const bounds = await chip.boundingBox();
  expect(bounds?.width).toBeLessThanOrEqual(56);
  await page.getByTestId("composer-input-shell").screenshot({ path: testInfo.outputPath("visualize-draft.png") });
  await chip.hover();
  await expect(chip.locator("svg")).toBeVisible();
  expect(await chip.boundingBox()).toEqual(bounds);
  await chip.click();
  await expect(chip).toHaveCount(0);
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue("绘制出以下的界面\n引用画布");
  await textarea.press("Enter");
  const sent = page.getByTestId("user-message-content").last();
  await expect(sent).toContainText("绘制出以下的界面");
  await expect(sent.getByTestId("user-command-pill")).toHaveCount(0);
});

test("visualize completes a project prompt in place and preserves its original submission", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill("解释抛物线");
  await textarea.press("Home");
  await page.keyboard.type("/VIS");
  const option = page.getByTestId("main-shortcut-item-visualize");
  await expect(option.getByText("/可视化", { exact: true })).toBeVisible();
  await textarea.press("Tab");
  const chip = page.getByTestId("composer-mode-chip-visualize");
  await expect(chip).toHaveText("可视化");
  await expect(textarea).toHaveValue("解释抛物线");
  await page.keyboard.insertText("用图形");
  const prompt = "/可视化 用图形解释抛物线";
  await expect(textarea).toHaveValue("用图形解释抛物线");
  await expect(option).toHaveCount(0);
  await textarea.press("Enter");
  const sent = page.getByTestId("user-message-content").last();
  await expect(sent.getByTestId("user-command-pill")).toHaveText("可视化");
  await expect(sent).toHaveText("可视化 用图形解释抛物线");
  await expect(chip).toHaveCount(0);
  await expect.poll(() => page.evaluate(text => {
    const sessions = (window as any).__WORKSPACE_ADMISSION_E2E__.savedSessions;
    const entry = [...sessions].reverse().flatMap(session => session?.runtimeSnapshot?.workspaceTurnQueue?.entries || [])
      .find(candidate => candidate.instruction.payload.text === text);
    return entry?.instruction.payload.dispatchHints;
  }, prompt)).toEqual({ subagentPreference: "unspecified" });
});

test("visualize also completes in global chat without selecting a workflow mode", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  await page.getByTitle("新建聊天", { exact: true }).click();
  await page.getByRole("button", { name: "系统设置", exact: true }).click();
  await page.getByTestId("settings-tab-general").click();
  await page.locator("select").filter({ has: page.locator('option[value="en"]') }).selectOption("en");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  const textarea = page.getByTestId("composer-textarea");
  const option = page.getByTestId("main-shortcut-item-visualize");
  const chip = page.getByTestId("composer-mode-chip-visualize");
  for (const example of ["Explain /可视化", "/可视化工具", "/visualize/a", "/visualizer"]) {
    await textarea.fill(example);
    await expect(option).toHaveCount(0);
    await expect(chip).toHaveCount(0);
    await expect(textarea).toHaveValue(example);
  }
  await textarea.fill("/可视");
  await option.getByText("/visualize", { exact: true }).click();
  await expect(textarea).toHaveValue("");
  await expect(textarea).toBeFocused();
  await expect(chip).toHaveText("Visualize");
  await expect(page.locator("[data-testid^='composer-mode-chip-']")).toHaveCount(1);
  await chip.click();
  await textarea.pressSequentially("/VISUALIZE Earth");
  await expect(chip).toHaveText("Visualize");
  await expect(textarea).toHaveValue("Earth");
  await chip.click();
  await textarea.press("Home");
  await page.keyboard.insertText("/可视化 ");
  await page.keyboard.insertText("Planet ");
  await expect(chip).toHaveText("Visualize");
  await expect(textarea).toHaveValue("Planet Earth");
});

for (const { language, query, command, alias, request } of [
  { language: "zh", query: "/问", command: "/问我", alias: "/追问", request: "梳理缓存设计的取舍" },
  { language: "en", query: "/gri", command: "/grill-me", alias: "/问我", request: "Clarify the cache design tradeoffs" },
] as const) {
  test(`the ${language} menu selects ${command} and typed aliases admit the same Plan interview`, async ({ page }, testInfo) => {
    await page.goto("/?e2eScenario=composer-main-shortcuts");
    await expect.poll(() => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().seedCount ?? 0)).toBeGreaterThan(0);
    if (language === "en") {
      await page.getByRole("button", { name: "系统设置", exact: true }).click();
      await page.getByTestId("settings-tab-general").click();
      await page.locator("select").filter({ has: page.locator('option[value="en"]') }).selectOption("en");
      await page.getByRole("button", { name: "Done", exact: true }).click();
    }

    const textarea = page.getByTestId("composer-textarea");
    const option = page.getByTestId("main-shortcut-item-grill-me");
    await textarea.fill(alias);
    await expect(option.getByText(command, { exact: true })).toBeVisible();
    await textarea.fill(query);
    await expect(option.getByText(command, { exact: true })).toBeVisible();
    await expect(option).toBeEnabled();
    await expect(option).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("main-shortcut-item-rules")).toHaveCount(0);
    if (language === "zh") {
      for (const theme of ["light", "dark", "black"] as const) {
        await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(option.getByText(command, { exact: true })).toBeVisible();
        await option.screenshot({ path: testInfo.outputPath(`plan-interview-${theme}.png`) });
      }
    }
    await textarea.press("Enter");
    await expect(textarea).toHaveValue("");
    const askChip = page.getByTestId("composer-mode-chip-grill");
    await expect(askChip).toHaveText(language === "en" ? "Ask" : "询问");
    await expect(option).toHaveCount(0);
    await textarea.fill(request);
    await textarea.press("Enter");
    await expect.poll(() => page.evaluate(text => {
      const sessions = (window as any).__WORKSPACE_ADMISSION_E2E__.savedSessions;
      const entry = [...sessions].reverse().flatMap(session => session?.runtimeSnapshot?.workspaceTurnQueue?.entries || [])
        .find(candidate => candidate.instruction.payload.text === text);
      return entry?.instruction.payload.dispatchHints;
    }, request)).toMatchObject({ explicitIntent: "plan", planInterviewMode: "grill" });
    await expect(askChip).toHaveCount(0);

    for (const prefix of [command, alias]) {
      const prompt = `${prefix} ${request}`;
      await textarea.fill(prompt);
      await textarea.press("Enter");
      await expect(textarea).not.toHaveValue(prompt);
      await expect.poll(() => page.evaluate(text => {
        const sessions = (window as any).__WORKSPACE_ADMISSION_E2E__.savedSessions;
        const entry = [...sessions].reverse().flatMap(session => session?.runtimeSnapshot?.workspaceTurnQueue?.entries || [])
          .find(candidate => candidate.instruction.payload.text === text);
        return entry?.instruction.payload.dispatchHints;
      }, prompt)).toMatchObject({ explicitIntent: "plan", planInterviewMode: "grill" });
    }
  });
}

test("Plan and Ask are independent compact chips and submit one interview before planning", async ({ page }, testInfo) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  const textarea = page.getByTestId("composer-textarea");
  const toolbar = page.getByTestId("composer-input-toolbar");
  const plan = toolbar.getByTestId("composer-mode-chip-plan");
  const ask = toolbar.getByTestId("composer-mode-chip-grill");
  const request = "梳理缓存设计的取舍\n保留两行任务正文";

  await textarea.fill(request);
  await textarea.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(0, 0));
  await textarea.press("/");
  await page.getByTestId("main-shortcut-item-plan").click();
  await expect(textarea).toHaveValue(request);
  await expect(plan).toHaveText("计划");

  await textarea.fill(`${request}\n/问`);
  await textarea.press("Enter");
  await expect(textarea).toHaveValue(`${request}\n`);
  await expect(plan).toBeVisible();
  await expect(ask).toHaveText("询问");
  const reasoning = toolbar.getByTestId("composer-reasoning-trigger");
  await expect(reasoning).toBeVisible();
  const fontSize = await reasoning.evaluate(el => getComputedStyle(el).fontSize);
  await textarea.hover();
  for (const chip of [plan, ask]) {
    await expect(chip).toHaveCSS("font-size", fontSize);
    await expect(chip.locator("svg")).toBeHidden();
  }
  const askBounds = await ask.boundingBox();
  await ask.hover();
  await expect(ask.locator("svg")).toBeVisible();
  await expect(plan.locator("svg")).toBeHidden();
  expect(await ask.boundingBox()).toEqual(askBounds);
  await toolbar.screenshot({ path: testInfo.outputPath("composer-modes-hover.png") });
  await ask.click();
  await expect(ask).toHaveCount(0);
  await expect(plan).toBeVisible();

  await textarea.fill("/问");
  await page.getByTestId("main-shortcut-item-grill-me").click();
  await textarea.hover();
  await ask.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(plan).toBeFocused();
  await expect(plan.locator("svg")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(plan).toHaveCount(0);
  await expect(textarea).toBeFocused();
  await expect(ask).toBeVisible();
  await textarea.fill("/");
  await textarea.press("Enter");
  await expect(textarea).toHaveValue("");
  await expect(plan).toBeVisible();
  await expect(ask).toBeVisible();
  const toolHeight = (await toolbar.getByTestId("composer-web-search-toggle").boundingBox())?.height;
  expect((await plan.boundingBox())?.height).toBe(toolHeight);
  expect((await ask.boundingBox())?.height).toBe(toolHeight);

  const visualize = toolbar.getByTestId("composer-mode-chip-visualize");
  await textarea.fill("/");
  await textarea.dispatchEvent("compositionstart", { data: "k" });
  await page.keyboard.insertText("可视化");
  await expect(textarea).toHaveValue("/可视化");
  await expect(visualize).toHaveCount(0);
  await textarea.dispatchEvent("compositionend", { data: "可视化" });
  await expect(textarea).toHaveValue("");
  await expect(visualize).toHaveText("可视化");
  await expect(visualize).toHaveCSS("font-size", fontSize);
  expect((await visualize.boundingBox())?.height).toBe(toolHeight);

  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await toolbar.screenshot({ path: testInfo.outputPath(`composer-modes-${theme}.png`) });
  }

  await visualize.click();
  await expect(plan).toBeVisible();
  await expect(ask).toBeVisible();
  await textarea.fill(request);
  await textarea.press("Enter");
  await expect.poll(() => page.evaluate(text => {
    const sessions = (window as any).__WORKSPACE_ADMISSION_E2E__.savedSessions;
    const entry = [...sessions].reverse().flatMap(session => session?.runtimeSnapshot?.workspaceTurnQueue?.entries || [])
      .find(candidate => candidate.instruction.payload.text === text);
    return entry?.instruction.payload.dispatchHints;
  }, request)).toMatchObject({ explicitIntent: "plan", planInterviewMode: "grill_then_plan" });
  await expect(plan).toHaveCount(0);
  await expect(ask).toHaveCount(0);
});

test("Rules replaces the planning chips and sends from the chip alone", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill("/");
  await page.getByTestId("main-shortcut-item-plan").click();
  await textarea.fill("/问");
  await page.getByTestId("main-shortcut-item-grill-me").click();
  await textarea.fill("/规则");
  await textarea.press("Enter");
  await expect(textarea).toHaveValue("");
  const rules = page.getByTestId("composer-mode-chip-rules");
  await expect(rules).toHaveText("规则");
  await expect(page.getByTestId("composer-mode-chip-plan")).toHaveCount(0);
  await expect(page.getByTestId("composer-mode-chip-grill")).toHaveCount(0);
  await page.getByTestId("composer-send-button").click();
  await expect.poll(() => page.evaluate(() => {
    const sessions = (window as any).__WORKSPACE_ADMISSION_E2E__.savedSessions;
    const entry = [...sessions].reverse().flatMap(session => session?.runtimeSnapshot?.workspaceTurnQueue?.entries || [])[0];
    return entry?.instruction.payload;
  })).toMatchObject({
    text: expect.stringMatching(/^[^/]/),
    dispatchHints: { explicitIntent: "plan", planPurpose: "rules" },
  });
  await expect(rules).toHaveCount(0);
});

test("Shift+Tab toggles plan intent mode in the MAIN composer", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");

  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill("需要先规划这个改动");
  await textarea.focus();
  await page.keyboard.press("Shift+Tab");

  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().lockedComposerIntent ?? null),
    )
    .toBe("plan");
  await expect(textarea).toHaveValue("需要先规划这个改动");

  await page.keyboard.press("Shift+Tab");
  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().lockedComposerIntent ?? null),
    )
    .toBe(null);
  await expect(textarea).toHaveValue("需要先规划这个改动");
});











for (const [label, mode, intent] of [["对话", "chat", "respond"], ["执行", "execute", "execute"]]) {
  test("desktop + mode enters workspace admission for one message only · " + mode, async ({ page }) => {
    await page.goto("/?e2eScenario=composer-main-shortcuts");
    const input = page.getByTestId("composer-textarea");
    const text = "检查项目配置";
    await input.fill(text);
    const selectMode = async (name: string) => {
      await page.getByTitle("附加文件", { exact: true }).click();
      const menu = page.getByTestId("composer-add-menu");
      await menu.getByRole("button", { name: "任务模式" }).click();
      await menu.getByRole("button", { name, exact: true }).click();
    };
    const chip = page.getByTestId("composer-mode-chip-" + mode);
    await selectMode(label);
    await expect(chip).toHaveText(label);
    await selectMode("自动");
    await expect(chip).toHaveCount(0);
    await selectMode(label);
    await expect(input).toHaveValue(text);
    await page.evaluate(() => (window as any).__CODELY_E2E__.setComposerRuntimeState({ isGenerating: true, agentStatus: "running" }));
    await page.getByTestId("composer-queue-button").click();
    await expect.poll(() => page.evaluate(prompt => {
      const sessions = (window as any).__WORKSPACE_ADMISSION_E2E__.savedSessions;
      const entries = sessions.flatMap((s: any) => s.runtimeSnapshot?.workspaceTurnQueue?.entries ?? []);
      return entries.find((e: any) => e.instruction.payload.text === prompt)?.instruction.payload.dispatchHints;
    }, text)).toMatchObject({ explicitIntent: intent });
    await expect(chip).toHaveCount(0);
  });
}

test("locked Plan intent remains exact while its durable Turn waits in FIFO", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");

  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill("/");
  await page.getByTestId("main-shortcut-item-plan").click();
  await textarea.fill("先检查运行时边界，再输出修复计划");

  await page.evaluate(() => (window as any).__CODELY_E2E__?.setComposerRuntimeState?.({
    isGenerating: true,
    agentStatus: "running",
  }));
  await page.getByTestId("composer-queue-button").click();

  await expect.poll(async () => page.evaluate(() => {
    const savedSessions = (window as any).__WORKSPACE_ADMISSION_E2E__?.savedSessions || [];
    for (const session of savedSessions as any[]) {
      const entries = session?.runtimeSnapshot?.workspaceTurnQueue?.entries || [];
      const admitted = entries.find((entry: any) =>
        entry?.instruction?.payload?.text === "先检查运行时边界，再输出修复计划"
      );
      if (!admitted) continue;
      const turn = (session?.runtimeSnapshot?.conversationTurns || []).find(
        (candidate: any) => candidate?.id === admitted?.receipt?.turnId,
      );
      return {
        hints: admitted.instruction.payload.dispatchHints || null,
        bypassesSemanticAdmission: admitted.instruction.payload.dispatchHints?.skipIntentResolution === true ||
          admitted.instruction.payload.dispatchHints?.resolvedIntent !== undefined ||
          admitted.instruction.payload.dispatchHints?.runtimeIntentOverride !== undefined,
        turnIntent: turn?.intent ?? null,
        turnDisplayIntent: turn?.displayIntent ?? null,
      };
    }
    return null;
  })).toMatchObject({
    hints: {
      // The capsule captures a capability ceiling. Its natural-language body
      // still goes through semantic admission when this FIFO entry dispatches.
      explicitIntent: "plan",
    },
    bypassesSemanticAdmission: false,
    turnIntent: "plan",
    turnDisplayIntent: "plan",
  });
  await expect.poll(async () =>
    page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().lockedComposerIntent ?? null),
  ).toBe(null);
});

test("persistence failure closes one memory-accepted Plan Turn and consumes its draft once", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");

  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill("/");
  await page.getByTestId("main-shortcut-item-plan").click();
  const prompt = "这条 Plan 即使持久化失败也必须作为回合收口";
  await textarea.fill(prompt);
  await page.evaluate(() => {
    (window as any).__WORKSPACE_ADMISSION_E2E__.failNextSave = true;
  });

  await page.getByTestId("composer-send-button").click();

  await expect(textarea).toHaveValue("");
  await expect.poll(async () =>
    page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().lockedComposerIntent ?? null),
  ).toBe(null);
  await expect(page.getByTestId("user-message-content")).toHaveCount(1);
  await expect(page.getByTestId("user-message-content")).toHaveText(prompt);
  await expect(page.getByTestId("assistant-final")).toHaveCount(1);
  await expect(page.getByTestId("assistant-final")).toContainText("Session 持久化失败");

  await expect.poll(async () => page.evaluate(() => {
    const entries = JSON.parse(window.localStorage.getItem("main.debugLog.v1") || "[]");
    return entries
      .filter((entry: { source?: string }) =>
        entry.source === "store.workspace_instruction_admission_memory_terminalized"
      )
      .map((entry: { message?: string }) => JSON.parse(String(entry.message || "{}")));
  })).toEqual([
    expect.objectContaining({
      turnId: expect.any(String),
      durability: "memory",
      resultKind: "error",
    }),
  ]);
  await expect(page.getByTestId("composer-send-button")).toBeDisabled();
});

test("user message bubble preserves multiline composer input", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");

  const multilinePrompt = "第一行需求\n第二行补充\n\n第四行结尾";
  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill(multilinePrompt);
  await page.getByTestId("composer-send-button").click();

  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().currentTurnPrompt ?? null),
    )
    .toBe(multilinePrompt);

  const userMessage = page.getByTestId("user-message-content").last();
  await expect(userMessage).toBeVisible();

  const rendered = await userMessage.evaluate((node) => {
    const paragraphs = Array.from(node.querySelectorAll("p"));
    return {
      paragraphTexts: paragraphs.map((p) => p.textContent),
      firstWhiteSpace: paragraphs[0] ? window.getComputedStyle(paragraphs[0]).whiteSpace : null,
      firstBottom: paragraphs[0] ? paragraphs[0].getBoundingClientRect().bottom : 0,
      secondTop: paragraphs[1] ? paragraphs[1].getBoundingClientRect().top : 0,
      innerText: (node as HTMLElement).innerText.trim(),
    };
  });
  expect(rendered.paragraphTexts).toEqual(["第一行需求\n第二行补充", "第四行结尾"]);
  expect(rendered.firstWhiteSpace).toBe("pre-wrap");
  expect(rendered.secondTop).toBeGreaterThan(rendered.firstBottom);
  expect(rendered.innerText).toBe(multilinePrompt);
});

test("MAIN shortcut intent survives transient empty Chinese IME composition", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");

  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill("/");
  await page.keyboard.press("Enter");

  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().lockedComposerIntent ?? null),
    )
    .toBe("plan");
  await expect(textarea).toHaveValue("");

  await textarea.evaluate((node: HTMLTextAreaElement) => {
    const setNativeValue = (value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(node, value);
    };
    node.focus();
    node.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "j" }));
    setNativeValue("j");
    node.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      data: "j",
      inputType: "insertCompositionText",
    }));
    setNativeValue("");
    node.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      data: "",
      inputType: "insertCompositionText",
    }));
  });

  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().lockedComposerIntent ?? null),
    )
    .toBe("plan");

  await textarea.evaluate((node: HTMLTextAreaElement) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(node, "计划一下中文输入");
    node.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      data: "计划一下中文输入",
      inputType: "insertCompositionText",
    }));
    node.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "计划一下中文输入" }));
  });

  await expect(textarea).toHaveValue("计划一下中文输入");
  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().lockedComposerIntent ?? null),
    )
    .toBe("plan");

  await page.getByTestId("composer-send-button").click();

  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().currentTurnIntent ?? null),
    )
    .toBe("plan");

  const snapshot = await page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.());
  expect(snapshot?.currentTurnPrompt).toBe("计划一下中文输入");
  expect(snapshot?.currentTurnPrompt).not.toContain("/计划");
});

test("MDEBUG stays hidden, preserves the admitted prompt, and submits as a plan turn", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");

  const textarea = page.getByTestId("composer-textarea");
  await textarea.fill("/M");

  await expect(page.getByText("MAIN 快捷入口").first()).toBeVisible();
  await expect(page.getByText("/MDEBUG")).toHaveCount(0);

  await textarea.fill("/MDEBUG\n# MAIN 用户反馈修复请求\n\n## 问题描述与复现步骤\n点击 Terminal 后没有显示输出。");
  await expect(page.getByText("MAIN 快捷入口")).toHaveCount(0);
  await page.getByTestId("composer-send-button").click();

  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().lockedComposerIntent),
    )
    .toBe(null);
  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().currentTurnIntent ?? null),
    )
    .toBe("plan");

  const snapshot = await page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.());
  expect(snapshot?.currentTurnTitle).toBe("MDEBUG：用户反馈自修复");
  expect(snapshot?.currentTurnIntent).toBe("plan");
  expect(snapshot?.currentTurnPrompt).toBe(
    "/MDEBUG\n# MAIN 用户反馈修复请求\n\n## 问题描述与复现步骤\n点击 Terminal 后没有显示输出。",
  );
  expect(snapshot?.currentTurnPrompt).not.toContain("[MDEBUG: USER FEEDBACK SELF-REPAIR]");
});


for (const [command, purpose] of [["/计划", null], ["/规则", "rules"]] as const) {
  test(`${command} with a body dispatches on the first Enter`, async ({ page }) => {
    await page.goto("/?e2eScenario=composer-main-shortcuts");
    const prompt = `${command} 保留人工约束并检查当前项目`;
    const textarea = page.getByTestId("composer-textarea");
    await textarea.fill(prompt);
    await expect(page.locator("[data-testid^='main-shortcut-item-']")).toHaveCount(0);
    await textarea.press("Enter");
    await expect.poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().workspaceTurnQueueCount ?? 0)).toBe(1);
    const admitted = await page.evaluate((text) => {
      const saved = (window as any).__WORKSPACE_ADMISSION_E2E__.savedSessions || [];
      const entry = [...saved].reverse().flatMap(session => session?.runtimeSnapshot?.workspaceTurnQueue?.entries || [])
        .find(candidate => candidate.instruction?.payload?.text === text);
      return {
        text: entry?.instruction.payload.text,
        explicitIntent: entry?.instruction.payload.dispatchHints.explicitIntent,
        purpose: entry?.instruction.payload.dispatchHints.planPurpose ?? null,
        receiptId: entry?.receipt.receiptId,
      };
    }, prompt);
    expect(admitted.text).toBe(prompt);
    expect(admitted.explicitIntent).toBe("plan");
    expect(admitted.purpose).toBe(purpose);
    expect(admitted.receiptId).toBeTruthy();
    // Queue persistence and the provider dispatch are separate async operations.
    await expect.poll(() => page.evaluate(() =>
      (window as any).__CODELY_E2E__.getSnapshot().providerDispatchAttemptCount)).toBeGreaterThan(0);
    await expect(textarea).toHaveValue("");
  });
}

test("composer reasoning menu combines thinking mode and effort beside send button", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    useAppStore.getState().setConfig((prev) => ({
      ...prev,
      activeProfile: "local",
      local: {
        ...prev.local,
        provider: "OMLX",
        endpoint: "http://127.0.0.1:8000/v1",
        model: "Muse-Glimmer-1.5-30B-oQ4e",
        reasoningMode: "auto",
        reasoningEffort: "auto",
      },
    }));
  });

  const toolbar = page.getByTestId("composer-input-toolbar");
  const trigger = toolbar.getByTestId("composer-reasoning-trigger");
  const send = page.getByTestId("composer-send-button");
  const panel = toolbar.getByTestId("composer-reasoning-panel");
  await expect(page.locator(".main-conversation-header").getByTestId("model-settings-button")).toContainText("Muse-Glimmer-1.5-30B-oQ4e");
  await expect(page.getByTestId("composer-reasoning-trigger")).toHaveCount(1);
  const readLocalReasoning = () => page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const { reasoningMode, reasoningEffort } = useAppStore.getState().config.local;
    return { reasoningMode, reasoningEffort };
  });

  await expect(trigger).toBeVisible();
  await expect(send).toBeVisible();
  const [triggerBox, sendBox] = await Promise.all([trigger.boundingBox(), send.boundingBox()]);
  expect(triggerBox).not.toBeNull();
  expect(sendBox).not.toBeNull();
  expect(triggerBox!.x + triggerBox!.width).toBeLessThanOrEqual(sendBox!.x);

  await expect(trigger).toHaveText("默认");
  await expect(trigger).toHaveClass(/\bis-active\b/);
  await trigger.click();
  await expect(panel).toBeVisible();
  const panelBox = await panel.boundingBox();
  expect(panelBox).not.toBeNull();
  expect(panelBox!.width).toBeLessThanOrEqual(232);
  await expect(page.getByTestId("composer-reasoning-capability-badge")).toHaveCount(0);
  const labelBox = await page.getByTestId("composer-reasoning-active-label").boundingBox();
  const brainBox = await page.getByTestId("composer-reasoning-mode-off").boundingBox();
  expect(labelBox).not.toBeNull();
  expect(brainBox).not.toBeNull();
  expect(brainBox!.x).toBeGreaterThan(labelBox!.x);
  const autoCircle = page.getByTestId("composer-reasoning-mode-auto");
  const initialCapsule = page.getByTestId("composer-reasoning-effort-capsule");
  await expect(autoCircle).toBeFocused();
  await expect(autoCircle).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("composer-reasoning-effort-low")).toBeVisible();
  await expect(page.getByTestId("composer-reasoning-effort-medium")).toBeVisible();
  await expect(page.getByTestId("composer-reasoning-effort-high")).toBeVisible();
  await expect(page.getByTestId("composer-reasoning-effort-xhigh")).toBeVisible();
  const [autoBox, initCapsuleBox] = await Promise.all([autoCircle.boundingBox(), initialCapsule.boundingBox()]);
  expect(autoBox).not.toBeNull();
  expect(initCapsuleBox).not.toBeNull();
  expect(autoBox!.x + autoBox!.width).toBeLessThanOrEqual(initCapsuleBox!.x);

  await page.getByTestId("composer-reasoning-effort-medium").click();
  await expect(trigger).toHaveText("Medium");
  expect(await readLocalReasoning()).toEqual({ reasoningMode: "on", reasoningEffort: "medium" });

  await page.getByTestId("composer-reasoning-mode-off").click();
  await expect(trigger).toHaveText("关闭");
  await expect(trigger).toHaveClass(/\bis-off\b/);
  await expect(page.getByTestId("composer-reasoning-mode-off")).toHaveAttribute("aria-pressed", "false");
  expect(await readLocalReasoning()).toEqual({ reasoningMode: "off", reasoningEffort: "medium" });

  await page.getByTestId("composer-reasoning-mode-off").click();
  await expect(trigger).toHaveText("Medium");
  await expect(page.getByTestId("composer-reasoning-mode-off")).toHaveAttribute("aria-pressed", "true");
  expect(await readLocalReasoning()).toEqual({ reasoningMode: "on", reasoningEffort: "medium" });

  await page.getByTestId("composer-reasoning-effort-high").click();
  await expect(trigger).toHaveText("High");
  expect(await readLocalReasoning()).toEqual({ reasoningMode: "on", reasoningEffort: "high" });

  const capsule = page.getByTestId("composer-reasoning-effort-capsule");
  await expect(capsule).toBeVisible();
  const lowBox = await page.getByTestId("composer-reasoning-effort-low").boundingBox();
  const xhighBox = await page.getByTestId("composer-reasoning-effort-xhigh").boundingBox();
  expect(lowBox).not.toBeNull();
  expect(xhighBox).not.toBeNull();
  const dragY = lowBox!.y + lowBox!.height / 2;
  await page.mouse.move(lowBox!.x + lowBox!.width / 2, dragY);
  await page.mouse.down();
  await page.mouse.move(xhighBox!.x + xhighBox!.width / 2, dragY, { steps: 10 });
  await page.mouse.up();
  await expect(trigger).toHaveText("XHigh");
  expect(await readLocalReasoning()).toEqual({ reasoningMode: "on", reasoningEffort: "xhigh" });

  await page.keyboard.press("ArrowLeft");
  await expect(trigger).toHaveText("High");
  expect(await readLocalReasoning()).toEqual({ reasoningMode: "on", reasoningEffort: "high" });

  await page.getByTestId("composer-reasoning-mode-off").click();
  await expect(trigger).toHaveText("关闭");
  expect(await readLocalReasoning()).toEqual({ reasoningMode: "off", reasoningEffort: "high" });
  const offLowBox = await page.getByTestId("composer-reasoning-effort-low").boundingBox();
  const mediumBox = await page.getByTestId("composer-reasoning-effort-medium").boundingBox();
  expect(offLowBox).not.toBeNull();
  expect(mediumBox).not.toBeNull();
  const offDragY = offLowBox!.y + offLowBox!.height / 2;
  await page.mouse.move(offLowBox!.x + offLowBox!.width / 2, offDragY);
  await page.mouse.down();
  await page.mouse.move(mediumBox!.x + mediumBox!.width / 2, offDragY, { steps: 8 });
  await page.mouse.up();
  await expect(trigger).toHaveText("Medium");
  expect(await readLocalReasoning()).toEqual({ reasoningMode: "on", reasoningEffort: "medium" });

  await page.getByTestId("composer-reasoning-effort-high").click();
  await expect(trigger).toHaveText("High");
  expect(await readLocalReasoning()).toEqual({ reasoningMode: "on", reasoningEffort: "high" });

  for (const theme of ["light", "dark", "black"] as const) {
    await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(panel).toBeVisible();
  }

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();

  await trigger.click();
  await expect(panel).toBeVisible();
  await page.getByTestId("composer-reasoning-open-settings").click();
  await expect(panel).toBeHidden();
  await expect(page.getByTestId("local-model-select")).toBeVisible();
  const advanced = page.getByTestId("local-advanced-compatibility");
  await expect(advanced).toBeVisible();
  await advanced.locator("summary").click();
  await expect(page.getByTestId("local-reasoning-mode-group")).toHaveCount(0);
  await expect(page.getByTestId("local-reasoning-effort-group")).toHaveCount(0);
  await page.getByTestId("settings-close").click();

  await trigger.click();
  await page.getByTestId("composer-reasoning-mode-auto").click();
  await expect(trigger).toHaveText("默认");
  await expect(trigger).toHaveClass(/\bis-active\b/);
  expect(await readLocalReasoning()).toEqual({ reasoningMode: "auto", reasoningEffort: "auto" });

  await page.getByTestId("composer-reasoning-effort-high").click();
  await expect(trigger).toHaveText("High");
  await autoCircle.click();
  await expect(trigger).toHaveText("默认");
  await expect(trigger).toHaveClass(/\bis-active\b/);
  await expect(page.getByTestId("composer-reasoning-active-label")).toHaveText("默认");
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(trigger).toHaveText("默认");
  await expect(trigger).toHaveClass(/\bis-active\b/);
  await trigger.click();
  await expect(autoCircle).toHaveAttribute("aria-pressed", "true");
  expect(await readLocalReasoning()).toEqual({ reasoningMode: "auto", reasoningEffort: "auto" });

  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    useAppStore.getState().setConfig((prev) => ({
      ...prev,
      local: {
        ...prev.local,
        model: "Qwen4-35B-A3B-oQ4e-mtp",
        reasoningMode: "auto",
        reasoningEffort: "auto",
      },
    }));
  });
  await expect(page.getByTestId("composer-reasoning-capability-badge")).toHaveCount(0);
  await expect(page.getByTestId("composer-reasoning-mode-auto")).toBeVisible();
  await expect(page.getByTestId("composer-reasoning-effort-low")).toBeVisible();
  await expect(page.getByTestId("composer-reasoning-effort-high")).toBeVisible();
  await expect(page.getByTestId("composer-reasoning-effort-xhigh")).toBeVisible();
  await expect(page.getByTestId("composer-reasoning-effort-medium")).toHaveCount(0);
});
