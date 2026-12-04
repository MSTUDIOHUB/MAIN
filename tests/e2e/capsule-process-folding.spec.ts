import { expect, test } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

test.beforeEach(({ page }) => installCapsuleFixtureStartup(page));

test("ChatArea checkpoints stay durable while Capsule shows only live guidance", async ({ page }) => {
  await page.goto("/?e2eScenario=capsule-model-explanation");

  const capsule = page.getByTestId("agent-explanation-capsule");
  const guidance = capsule.getByTestId("capsule-guidance-label");
  await expect(capsule.getByTestId("capsule-status-label")).toHaveCount(0);
  await expect(capsule.getByTestId("capsule-activity-label")).toHaveCount(0);
  await expect(capsule).toHaveAttribute("data-activity-kind", "tool");
  await expect(guidance).toHaveText("正在搜索内容");
  await expect(capsule).not.toContainText("让我继续查看");
  await expect(capsule).not.toContainText("保留这条模型说明");
  await expect(capsule).not.toContainText("read_file");
  await expect(capsule).not.toContainText("grep_search");
  await expect(capsule).not.toContainText("暂无工具调用");
  await expect(capsule).not.toContainText("tool:");
  await expect(capsule).not.toContainText("等待您的下一步指令");
  const overflowOwners = await capsule.evaluate((element) => {
    const inner = element.querySelector<HTMLElement>(".agent-explanation-scroll-container");
    return {
      shellOverflowY: getComputedStyle(element).overflowY,
      innerOverflowY: inner ? getComputedStyle(inner).overflowY : "",
      innerScrollbarWidth: inner ? getComputedStyle(inner).scrollbarWidth : "",
    };
  });
  expect(overflowOwners).toEqual({
    shellOverflowY: "hidden",
    innerOverflowY: "auto",
    innerScrollbarWidth: "none",
  });
  const firstUpdate = page.getByText("已确认阶段性结论应留在 ChatArea，实时动作应进入 Capsule。");
  const secondUpdate = page.getByText("已确认重复展示来自同一工具前言被同时投影；Capsule 只保留精简判断。");
  const chat = page.locator('[data-testid="chat-scroll-container"]');
  // Intermediate model feedback is folded into the process timeline while collapsed.
  await expect(firstUpdate).toHaveCount(0);
  await expect(secondUpdate).toHaveCount(0);
  await expect(chat).not.toContainText("阶段结论：");
  await expect(chat).not.toContainText(
    "让我继续查看 ChatArea.tsx，确认 Capsule 的实时投影入口。",
  );
  await expect(page.getByTestId("turn-activity-notice")).toHaveCount(0);
  await expect(page.getByTestId("effective-progress-ledger")).toHaveCount(0);

  const runStatusTrigger = page.getByTitle("查看本轮活动");
  await runStatusTrigger.hover();
  await expect(runStatusTrigger).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
  const hoverFitsScrollContainer = await runStatusTrigger.evaluate((button) => {
    const buttonBounds = button.getBoundingClientRect();
    const scrollBounds = button.closest(".agent-explanation-scroll-container")!.getBoundingClientRect();
    return buttonBounds.left >= scrollBounds.left && buttonBounds.right <= scrollBounds.right;
  });
  expect(hoverFitsScrollContainer).toBe(true);
  await runStatusTrigger.click();
  const progressPopover = page.getByTestId("effective-progress-popover");
  await expect(progressPopover).toBeVisible();
  await expect(page.getByRole("button", { name: "关闭本轮活动" })).toBeFocused();
  await expect(progressPopover.getByRole("heading", { name: "本轮活动" })).toBeVisible();
  await expect(progressPopover.getByTestId("run-status-current-activity")).toContainText("正在搜索内容");
  const history = progressPopover.getByTestId("turn-activity-row");
  await expect(history).toHaveCount(3);
  await expect(history.filter({ hasText: "ChatArea.tsx" })).toHaveCount(1);
  await expect(history.filter({ hasText: "运行命令" })).toHaveCount(1);
  await expect(progressPopover).not.toContainText("npm run test:workflow-assets");
  await expect(progressPopover).not.toContainText("已确认阶段性结论");

  for (const mode of ["light", "dark", "black"] as const) {
    await page.evaluate((themeMode) => (window as any).__CODELY_E2E__?.setThemeMode?.(themeMode), mode);
    await expect.poll(async () => (
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().themeMode ?? null)
    )).toBe(mode);
    await expect(progressPopover).toBeVisible();
    await expect(guidance).toHaveText("正在搜索内容");
    const capsuleSurface = await capsule.evaluate((element) => {
      const capsuleStyle = getComputedStyle(element);
      const guidance = element.querySelector<HTMLElement>('[data-testid="capsule-guidance-label"]');
      const status = guidance?.querySelector<HTMLElement>("[aria-live]") || null;
      const statusStyle = status ? getComputedStyle(status) : null;
      return {
        backgroundColor: capsuleStyle.backgroundColor,
        statusColor: statusStyle?.color || "",
        statusTextOverflow: statusStyle?.textOverflow || "",
      };
    });
    expect(capsuleSurface.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(capsuleSurface.statusColor).not.toBe("");
    expect(capsuleSurface.statusTextOverflow).not.toBe("ellipsis");
    const surface = await progressPopover.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        backgroundColor: style.backgroundColor,
        borderColor: style.borderTopColor,
        fitsViewport: element.getBoundingClientRect().width <= window.innerWidth,
      };
    });
    expect(surface.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(surface.borderColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(surface.fitsViewport).toBe(true);
  }

  await page.keyboard.press("Escape");
  await expect(progressPopover).toBeHidden();
  await expect(runStatusTrigger).toBeFocused();

  const timeline = page.getByTestId("live-turn-process-timeline");
  await expect(timeline).toBeVisible();
  const processDisclosure = page.getByTestId("live-turn-process-toggle");
  await expect(processDisclosure).toHaveAttribute("aria-expanded", "false");
  await expect(processDisclosure).toContainText("本轮活动");
  await expect(timeline).toBeVisible();
  await expect(page.getByTestId("live-turn-process-details")).toHaveCount(0);
  await expect(capsule.getByTestId("capsule-status-label")).toHaveCount(0);
  await expect(guidance).toHaveText("正在搜索内容");
  await expect(firstUpdate).toHaveCount(0);
  await expect(secondUpdate).toHaveCount(0);

  await processDisclosure.focus();
  await processDisclosure.press("Enter");
  await expect(timeline).toBeVisible();
  await expect(processDisclosure).toHaveAttribute("aria-expanded", "true");
  await expect(timeline.getByTestId("tool-status-label")).toHaveCount(1);
  await expect(page.getByTestId("tool-collapsed-summary")).toHaveCount(0);
  await expect(page.getByTestId("chat-operation-summary")).toHaveCount(0);
  await expect(page.getByTestId("completed-tool-group-summary")).toHaveCount(0);

  await expect(page.getByTestId("live-turn-step")).toHaveCount(5);
  const firstUpdateStep = page.getByTestId("live-turn-step").filter({
    hasText: "已确认阶段性结论应留在 ChatArea",
  });
  await firstUpdateStep.getByTestId("turn-archive-step-toggle").click();
  await expect(firstUpdate).toHaveCount(1);
  const secondUpdateStep = page.getByTestId("live-turn-step").filter({
    hasText: "已确认重复展示来自同一工具前言被同时投影",
  });
  await secondUpdateStep.getByTestId("turn-archive-step-toggle").click();
  await expect(secondUpdate).toHaveCount(1);
  const completedCommandStep = page.getByTestId("live-turn-step").filter({
    hasText: "npm run test:workflow-assets",
  });
  const completedCommandToggle = completedCommandStep.getByTestId("turn-archive-step-toggle");
  await expect(completedCommandToggle).toHaveAttribute("aria-expanded", "false");
  await completedCommandToggle.click();
  await expect(completedCommandToggle).toHaveAttribute("aria-expanded", "true");
  await completedCommandStep.getByRole("button", {
    name: /运行命令：npm run test:workflow-assets/,
  }).click();
  await expect(completedCommandStep.getByTestId("turn-archive-step-details")).toContainText("运行回归测试确认折叠状态");
  const activeScopeStep = page.getByTestId("live-turn-step").filter({
    hasText: "src/main.js",
  });
  await expect(activeScopeStep.getByTestId("turn-archive-step-toggle")).toBeVisible();
  await expect(activeScopeStep.getByTestId("turn-archive-step-toggle")).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await expect(activeScopeStep.getByTestId("turn-archive-step-details")).toContainText(
    "src/main.js",
  );

  await page.reload();
  await expect(page.locator('[data-testid="chat-scroll-container"]')).not.toContainText("阶段结论：");
  await expect(page.getByTestId("live-turn-process-toggle")).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("已确认阶段性结论应留在 ChatArea，实时动作应进入 Capsule。")).toHaveCount(0);
  await expect(page.getByText("已确认重复展示来自同一工具前言被同时投影；Capsule 只保留精简判断。")).toHaveCount(0);
  await expect(page.getByTestId("agent-explanation-capsule")).not.toContainText("保留这条模型说明");
  await expect(page.getByTestId("capsule-guidance-label")).toHaveText("正在搜索内容");
  await expect(page.getByTestId("capsule-activity-label")).toHaveCount(0);
});

test("Capsule uses a concise action for a structured running tool", async ({ page }) => {
  await page.goto("/?e2eScenario=capsule-progress-only");

  const capsule = page.getByTestId("agent-explanation-capsule");
  await expect(capsule).toBeVisible();
  await expect(capsule.getByTestId("capsule-status-label")).toHaveCount(0);
  await expect(capsule.getByTestId("capsule-guidance-label")).toHaveText("正在搜索内容");
  await expect(capsule.getByTestId("capsule-activity-label")).toHaveCount(0);
  await expect(capsule).not.toContainText("grep_search");
  await expect(page.getByTestId("turn-activity-notice")).toHaveCount(0);
  await expect(page.getByTestId("effective-progress-ledger")).toHaveCount(0);
});

test("active Capsule uses the known phase before concrete activity arrives", async ({ page }) => {
  await page.goto("/?e2eScenario=capsule-phase-fallback");

  const capsule = page.getByTestId("agent-explanation-capsule");
  await expect(capsule).toBeVisible();
  await expect(capsule).toHaveAttribute("data-guidance-source", "phase");
  await expect(capsule.getByTestId("capsule-status-label")).toHaveCount(0);
  await expect(capsule.getByTestId("capsule-guidance-label")).toContainText("执行");
  await expect(capsule).not.toContainText("下一项可验证的读取");
});

test("turn process timeline stays inside its frame in a narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 720 });
  await page.goto("/?e2eScenario=capsule-model-explanation");

  await expect(page.getByTestId("capsule-status-label")).toHaveCount(0);
  await expect(page.getByTestId("capsule-activity-label")).toHaveCount(0);
  const guidance = page.getByTestId("capsule-guidance-label");
  await expect(guidance).toHaveText("正在搜索内容");
  const statusMetrics = await guidance.evaluate((element) => {
    const status = element.querySelector<HTMLElement>("[aria-live]");
    const style = status ? getComputedStyle(status) : null;
    return {
      overflowWrap: style?.overflowWrap || "",
      textOverflow: style?.textOverflow || "",
      height: element.getBoundingClientRect().height,
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
      capsuleWidth: element.closest('[data-testid="agent-explanation-capsule"]')?.getBoundingClientRect().width || 0,
    };
  });
  expect(statusMetrics.overflowWrap).toBe("anywhere");
  expect(statusMetrics.textOverflow).not.toBe("ellipsis");
  expect(statusMetrics.height).toBeGreaterThan(0);
  expect(statusMetrics.clientWidth).toBeLessThanOrEqual(statusMetrics.capsuleWidth);
  expect(statusMetrics.scrollWidth).toBeLessThanOrEqual(statusMetrics.clientWidth + 1);

  const timeline = page.getByTestId("live-turn-process-timeline");
  await expect(timeline).toBeVisible();
  await page.getByTestId("live-turn-process-toggle").click();
  await expect(page.getByTestId("live-turn-step")).toHaveCount(5);

  const overflowing = await page.evaluate(() => {
    const selector = [
      '[data-testid="live-turn-process-timeline"]',
      '[data-testid="live-turn-process-toggle"]',
      '[data-testid="live-turn-process-details"]',
      '[data-testid="live-turn-step"]',
      '[data-testid="turn-archive-step-toggle"]',
      '[data-testid="turn-archive-step-details"]',
    ].join(",");
    return Array.from(document.querySelectorAll<HTMLElement>(selector))
      .map((element) => ({
        testId: element.getAttribute("data-testid"),
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        text: (element.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120),
      }))
      .filter((entry) => entry.scrollWidth - entry.clientWidth > 2);
  });

  expect(overflowing).toEqual([]);
});
