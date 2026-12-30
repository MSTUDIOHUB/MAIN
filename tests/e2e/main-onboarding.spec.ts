import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!window.sessionStorage.getItem("__CODELY_E2E_STORAGE_RESET__")) {
      window.localStorage.clear();
      window.sessionStorage.setItem("__CODELY_E2E_STORAGE_RESET__", "1");
    }
    let callback = 0;
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener() {} };
    (window as any).__TAURI_INTERNALS__ ??= {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: () => ++callback,
      unregisterCallback() {},
      invoke: async (command: string) => {
        if (command === "plugin:event|listen") return ++callback;
        if (["list_all_session_snapshots", "list_legacy_session_files", "list_project_sessions", "rebuild_project_sessions_index", "discover_personal_agent_skills"].includes(command)) return [];
        if (command === "cleanup_legacy_image_studio_outputs") return { removedDirectories: 0 };
        if (command === "list_directory") return [{ name: "README.md", is_dir: false }];
        return null;
      },
    };
  });
});

test("composer help opens the MAIN guide without submitting a turn", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");

  const helpButton = page.getByTestId("composer-help-button");
  await expect(helpButton).toBeVisible();
  await expect(helpButton).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator('[data-testid="composer-permissions"] + [data-testid="composer-engine-api-trigger"] + [data-testid="composer-help-button"]:last-child')).toBeVisible();
  await expect(helpButton.locator("svg circle")).toHaveCount(1);

  await helpButton.click();

  const guide = page.getByTestId("main-onboarding-panel");
  const dismissButton = page.getByTestId("main-onboarding-dismiss");
  await expect(guide).toBeVisible();
  await expect(helpButton).toHaveAttribute("aria-expanded", "true");
  await expect(dismissButton).toBeFocused();
  await expect(guide).toContainText("MAIN 使用指南");
  await expect(guide).toContainText("斜杠命令");
  await expect(guide).toContainText("/可视化 或 /visualize");
  await expect(guide).toContainText("/计划");
  await expect(guide).toContainText("/规则");
  await expect(guide).toContainText("@ 引用文件");
  await expect(guide).toContainText("输入 @ 可引用项目中的文件");
  await expect(guide).toContainText("$ 技能快捷菜单");
  await expect(guide).toContainText("输入 $ 搜索当前已添加且启用的技能");
  await expect(guide).toContainText("↑↓ 选择，Enter / Tab 插入，Esc 关闭");
  await expect(guide).toContainText("已关闭来源的技能不会出现在菜单中");
  await expect(guide).toContainText("自动审查");
  await expect(guide).toContainText("全局聊天");
  await expect(guide).toContainText("完全访问");
  await expect(guide.getByRole("button")).toHaveCount(1);
  await expect(guide).not.toContainText("游戏开发与 MCP 工作现在统一进入");
  const workflow = await guide.locator("[data-guide-card]").filter({ has: page.getByText("工作流", { exact: true }) }).boundingBox();
  const controls = await guide.locator("[data-guide-card]").filter({ hasText: "自动审查与子智能体" }).boundingBox();
  expect(workflow).not.toBeNull();
  expect(controls?.y).toBe(workflow?.y);
  expect(controls?.x ?? 0).toBeGreaterThan(workflow?.x ?? 0);

  await expect.poll(async () =>
    page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().currentTurnPrompt ?? null),
  ).toBe(null);

  await page.keyboard.press("Escape");
  await expect(guide).toBeHidden();
  await expect(helpButton).toHaveAttribute("aria-expanded", "false");
  await expect(helpButton).toBeFocused();

  const textarea = page.getByTestId("composer-textarea");
  await expect(page.getByTitle("引用文件", { exact: true })).toHaveCount(0);
  await textarea.fill("@");
  await expect(page.getByText("输入关键词搜索文件...", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "README.md" })).toBeVisible();
  await textarea.press("Escape");
  await expect(page.getByText("输入关键词搜索文件...", { exact: true })).toHaveCount(0);

  await textarea.fill("/");
  await expect(page.getByText("MAIN 快捷入口").first()).toBeVisible();
  await expect(page.getByTestId("main-shortcut-item-plan")).toBeVisible();
  await expect(textarea).toHaveAttribute("aria-expanded", "true");
  await expect(textarea).toHaveAttribute("aria-controls", "main-slash-command-menu");
  await expect(page.getByRole("listbox", { name: "MAIN 斜杠命令" })).toBeVisible();
  await expect(page.getByTestId("main-shortcut-item-plan")).toHaveAttribute("role", "option");
});

test("composer help explains Skill search and selection keys in English", async ({ page }) => {
  await page.goto("/?e2eScenario=composer-main-shortcuts");
  await expect.poll(() => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().seedCount || 0)).toBeGreaterThan(0);
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    useAppStore.getState().setConfig((config) => ({ ...config, language: "en" }));
  });
  await page.getByTestId("composer-help-button").click();
  const guide = page.getByTestId("main-onboarding-panel");
  await expect(guide).toContainText("/visualize");
  await expect(guide).toContainText("$ Skill shortcuts");
  await expect(guide).toContainText("Type $ to search Skills currently added and enabled in MAIN.");
  await expect(guide).toContainText("↑↓ to choose, Enter / Tab to insert, and Esc to close.");
  await expect(guide).toContainText("Skills from disabled sources are excluded.");
  await expect.poll(() => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().currentTurnPrompt ?? null)).toBe(null);
});

for (const theme of ["light", "dark", "black"] as const) {
  test(`MAIN guide remains readable in ${theme} theme`, async ({ page }, testInfo) => {
    await page.goto("/?e2eScenario=composer-main-shortcuts");
    await page.evaluate((nextTheme) => {
      (window as any).__CODELY_E2E__?.setThemeMode?.(nextTheme);
    }, theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    await page.getByTestId("composer-help-button").click();
    const guide = page.getByTestId("main-onboarding-panel");
    await expect(guide).toBeVisible();
    await expect(guide).toHaveAttribute("data-theme-mode", theme);
    await expect(guide).toContainText("$ 技能快捷菜单");

    const contrast = await guide.evaluate((node) => {
      const card = node.querySelector("[data-guide-card]") as HTMLElement | null;
      const cardTitle = node.querySelector("[data-guide-card-title]") as HTMLElement | null;
      const rgb = (value: string) => (value.match(/[\d.]+/g) || [])
        .slice(0, 3)
        .map(Number);
      const luminance = (channels: number[]) => {
        const linear = channels.map((channel) => {
          const normalized = channel / 255;
          return normalized <= 0.03928
            ? normalized / 12.92
            : ((normalized + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
      };
      const foreground = cardTitle ? rgb(getComputedStyle(cardTitle).color) : [];
      const background = card ? rgb(getComputedStyle(card).backgroundColor) : [];
      const foregroundLuminance = foreground.length === 3 ? luminance(foreground) : 0;
      const backgroundLuminance = background.length === 3 ? luminance(background) : 0;
      return {
        cardBackground: card ? getComputedStyle(card).backgroundColor : "",
        cardTitleColor: cardTitle ? getComputedStyle(cardTitle).color : "",
        contrastRatio:
          (Math.max(foregroundLuminance, backgroundLuminance) + 0.05) /
          (Math.min(foregroundLuminance, backgroundLuminance) + 0.05),
      };
    });
    expect(contrast.cardBackground).not.toBe("");
    expect(contrast.cardTitleColor).not.toBe("");
    expect(contrast.contrastRatio).toBeGreaterThanOrEqual(7);
    await guide.screenshot({ path: testInfo.outputPath(`main-guide-${theme}.png`), animations: "disabled" });

    await page.keyboard.press("Escape");
    await expect(page.getByTestId("composer-help-button")).toBeFocused();
    const shell = page.getByTestId("composer-input-shell");
    await page.getByTestId("chat-scroll-container").focus();
    const readRingColor = () => shell.evaluate(async el => {
      await Promise.all(el.getAnimations().map(animation => animation.finished));
      return getComputedStyle(el).boxShadow.match(/^(.*?) 0px 0px 0px 1px/)?.[1];
    });
    const idleRing = await readRingColor();
    expect(idleRing).toBeTruthy();
    const idleBounds = await shell.boundingBox();
    await page.getByTestId("composer-textarea").focus();
    const focusRing = await readRingColor();
    expect(focusRing).toBeTruthy();
    expect(focusRing).not.toBe(idleRing);
    expect(await shell.boundingBox()).toEqual(idleBounds);
    await expect(shell).toHaveCSS("border-top-width", "0px");
    await expect(shell).toHaveCSS("border-bottom-width", "0px");
    await expect(page.getByTestId("composer-input-toolbar")).toHaveCSS("border-top-width", "0px");
    const send = page.getByRole("button", { name: "发送消息" });
    await expect(send).toBeDisabled();
    await expect(send).toHaveCSS("width", "32px");
    await expect(send).toHaveCSS("height", "32px");
    const radius = await send.evaluate(button => parseFloat(getComputedStyle(button).borderTopLeftRadius));
    expect(radius).toBeGreaterThanOrEqual(16);
    const bottomGap = await send.evaluate(button => {
      const shell = button.closest('[data-testid="composer-input-shell"]')!;
      return shell.getBoundingClientRect().bottom - button.getBoundingClientRect().bottom;
    });
    expect(bottomGap).toBeCloseTo(10, 0);
    await expect(send.locator("svg")).toHaveCount(1);
    await page.getByTestId("composer-textarea").fill("检查这个项目");
    await expect(send).toBeEnabled();
    await shell.screenshot({ path: testInfo.outputPath(`main-composer-${theme}.png`), animations: "disabled" });
  });
}
