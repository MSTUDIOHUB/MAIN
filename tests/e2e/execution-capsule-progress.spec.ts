import { expect, test, type Page } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

const ACTIVE_CAPSULE_STATUSES = ["analyzing", "planning", "executing", "validating", "recovering"] as const;
const INACTIVE_CAPSULE_STATUSES = [
  "awaiting_approval",
  "awaiting_permission",
  "awaiting_choice",
  "paused",
  "completed",
  "partial",
  "blocked",
  "canceled",
  "error",
] as const;

async function readCapsuleBeam(page: Page) {
  return page.getByTestId("agent-explanation-capsule").evaluate((capsule) => {
    const beam = capsule.querySelector<HTMLElement>("[data-testid='capsule-rotate-beam']");
    const beamStyle = beam ? getComputedStyle(beam) : null;
    const glowStyle = getComputedStyle(capsule, "::before");
    const surfaceBorderProbe = document.createElement("span");
    surfaceBorderProbe.style.color = "var(--surface-border)";
    document.body.appendChild(surfaceBorderProbe);
    const surfaceBorderColor = getComputedStyle(surfaceBorderProbe).color;
    surfaceBorderProbe.remove();
    return {
      capsuleBorderColor: getComputedStyle(capsule).borderTopColor,
      surfaceBorderColor,
      beamOpacity: Number(beamStyle?.opacity || 0),
      beamPointerEvents: beamStyle?.pointerEvents || "",
      beamTransitionDuration: beamStyle?.transitionDuration || "",
      beamMaskComposite: beamStyle?.maskComposite || beamStyle?.getPropertyValue("-webkit-mask-composite") || "",
      childElementCount: beam?.childElementCount || 0,
      inheritedAccentLight: beamStyle?.getPropertyValue("--accent-light").trim() || "",
      animationName: beamStyle?.animationName || "",
      animationDuration: beamStyle?.animationDuration || "",
      animationTimingFunction: beamStyle?.animationTimingFunction || "",
      animationIterationCount: beamStyle?.animationIterationCount || "",
      animationPlayState: beamStyle?.animationPlayState || "",
      backgroundImage: beamStyle?.backgroundImage || "",
      filter: beamStyle?.filter || "",
      glow: {
        opacity: Number(glowStyle.opacity || 0),
        animationName: glowStyle.animationName,
        animationDuration: glowStyle.animationDuration,
        animationTimingFunction: glowStyle.animationTimingFunction,
        animationPlayState: glowStyle.animationPlayState,
        backgroundImage: glowStyle.backgroundImage,
        filter: glowStyle.filter,
      },
    };
  });
}

test.beforeEach(({ page }) => installCapsuleFixtureStartup(page));

// These tests call the scenario bridge immediately. Navigation can finish
// before the dev harness has registered its controls, particularly in WebKit.
async function openCapsuleScenario(page: Page, name: "panel-stability" | "pending-tool-review" | "orphan-pending-review") {
  const scenario = "execution-capsule-" + name;
  await page.goto("/?e2eScenario=" + scenario);
  await page.waitForFunction(expected => {
    const bridge = (window as any).__CODELY_E2E__;
    return bridge?.initialized && bridge.scenario === expected;
  }, scenario);
}

test("Runtime provider deadline settles in the browser event loop", async ({ page }) => {
  await page.goto("/?e2eScenario=execution-capsule-execution-progress");
  const result = await page.evaluate(async () => {
    const { withRuntimeV2HardDeadline } = await import(
      "/src/store/runtime/hardDeadline.ts"
    );
    const startedAt = performance.now();
    try {
      await withRuntimeV2HardDeadline({
        timeoutMs: 20,
        timeoutError: "EXPECTED_BROWSER_DEADLINE",
        task: () => new Promise(() => undefined),
      });
      return { message: "settled_without_error", elapsedMs: performance.now() - startedAt };
    } catch (error) {
      return {
        message: error instanceof Error ? error.message : String(error),
        elapsedMs: performance.now() - startedAt,
      };
    }
  });
  expect(result.message).toBe("EXPECTED_BROWSER_DEADLINE");
  expect(result.elapsedMs).toBeGreaterThanOrEqual(15);
  expect(result.elapsedMs).toBeLessThan(1_000);
});

test("Capsule beam uses one continuous masked Rotate gradient", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/?e2eScenario=execution-capsule-execution-progress");

  const capsule = page.getByTestId("agent-explanation-capsule");
  await expect(capsule).toBeVisible();
  await expect(page.getByTestId("capsule-rotate-beam")).toHaveCount(1);

  for (const status of ACTIVE_CAPSULE_STATUSES) {
    await capsule.evaluate((element, nextStatus) => element.setAttribute("data-capsule-status", nextStatus), status);
    const beam = await readCapsuleBeam(page);
    expect(beam.beamOpacity).toBeGreaterThan(0);
    expect(beam.beamPointerEvents).toBe("none");
    expect(beam.beamTransitionDuration).toBe("0.2s");
    expect(beam.beamMaskComposite).toMatch(/exclude|xor/);
    expect(beam.childElementCount).toBe(0);
    expect(beam.animationName).toBe("capsule-beam-travel");
    expect(beam.animationDuration).toBe("4.2s");
    expect(beam.animationTimingFunction).toBe("linear");
    expect(beam.animationIterationCount).toBe("infinite");
    expect(beam.animationPlayState).toBe("running");
    expect(beam.backgroundImage).toContain("conic-gradient");
    expect(beam.filter).toBe("none");
    expect(beam.glow.opacity).toBeGreaterThan(0);
    expect(beam.glow.animationName).toBe("capsule-beam-travel");
    expect(beam.glow.animationDuration).toBe("4.2s");
    expect(beam.glow.animationTimingFunction).toBe("linear");
    expect(beam.glow.animationPlayState).toBe("running");
    expect(beam.glow.backgroundImage).toContain("conic-gradient");
    expect(beam.glow.filter).toContain("blur(9px)");
  }

  for (const status of INACTIVE_CAPSULE_STATUSES) {
    await capsule.evaluate((element, nextStatus) => element.setAttribute("data-capsule-status", nextStatus), status);
    await expect.poll(async () => (await readCapsuleBeam(page)).beamOpacity).toBeLessThan(0.01);
    const beam = await readCapsuleBeam(page);
    expect(beam.animationPlayState).toBe("paused");
    expect(beam.glow.animationPlayState).toBe("paused");
    expect(beam.glow.opacity).toBeLessThan(0.01);
  }
});

test("Capsule beam follows theme intensity and keeps the same motion when collapsed", async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/?e2eScenario=execution-capsule-execution-progress");
  await page.evaluate(() => (window as any).__CODELY_E2E__?.setTheme?.("green"));

  const capsule = page.getByTestId("agent-explanation-capsule");
  const snapshotStyle = await page.addStyleTag({ content: `
    html[data-capsule-beam-snapshot] .capsule-rotate-beam {
      animation: none !important;
      --capsule-beam-angle: 0deg !important;
    }
    html[data-capsule-beam-snapshot] .agent-explanation-capsule::before {
      animation: none !important;
      --capsule-beam-angle: 0deg !important;
    }
  ` });
  await page.evaluate(() => document.documentElement.setAttribute("data-capsule-beam-snapshot", ""));
  const expectedStrength = { light: 0.56, dark: 0.72, black: 0.78 } as const;
  for (const mode of ["light", "dark", "black"] as const) {
    await page.evaluate((themeMode) => (window as any).__CODELY_E2E__?.setThemeMode?.(themeMode), mode);
    await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
    await expect.poll(async () => (await readCapsuleBeam(page)).beamOpacity).toBeCloseTo(expectedStrength[mode], 2);

    const beam = await readCapsuleBeam(page);
    const accentLight = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent-light").trim());
    expect(beam.beamOpacity).toBeCloseTo(expectedStrength[mode], 2);
    expect(beam.inheritedAccentLight).toBe(accentLight);
    expect(beam.capsuleBorderColor).toBe(beam.surfaceBorderColor);
    const screenshotPath = testInfo.outputPath(`capsule-rotate-beam-${mode}.png`);
    await capsule.screenshot({ path: screenshotPath });
    await testInfo.attach(`capsule-rotate-beam-${mode}`, { path: screenshotPath, contentType: "image/png" });
  }
  await page.evaluate(() => document.documentElement.removeAttribute("data-capsule-beam-snapshot"));
  await snapshotStyle.evaluate((element) => element.remove());

  await page.getByTitle("隐藏").click();
  await expect(capsule).toHaveClass(/collapsed-ring/);
  const collapsed = await readCapsuleBeam(page);
  expect(collapsed.animationPlayState).toBe("running");
  const collapsedAnimations = await capsule.evaluate((element) => ({
    capsule: getComputedStyle(element).animationName,
    icon: getComputedStyle(element.querySelector<SVGElement>(".capsule-expand svg")!).animationName,
  }));
  expect(collapsedAnimations.capsule).toBe("none");
  expect(collapsedAnimations.icon).toBe("none");
  const collapsedScreenshotPath = testInfo.outputPath("capsule-rotate-beam-collapsed.png");
  await capsule.screenshot({ path: collapsedScreenshotPath });
  await testInfo.attach("capsule-rotate-beam-collapsed", { path: collapsedScreenshotPath, contentType: "image/png" });
});

test("Capsule beam becomes a static low-intensity indicator for reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?e2eScenario=execution-capsule-execution-progress");

  const beam = await readCapsuleBeam(page);
  expect(beam.beamOpacity).toBeCloseTo(0.72 * 0.42, 2);
  expect(beam.animationName).toBe("none");
});

test("ExecutionCapsule does not invent execution step progress from plain tool activity", async ({ page }) => {
  await page.goto("/?e2eScenario=execution-capsule-execution-progress");

  await expect(page.getByTestId("execution-capsule-shell")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-execution-badge")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-execution-progress")).toHaveCount(0);
});

for (const mode of ["light", "dark", "black"] as const) {
  test(`Only the chat task card distinguishes saved edits from completed and blocked work in ${mode}`, async ({ page }) => {
    await openCapsuleScenario(page, "panel-stability");
    await page.evaluate(async themeMode => {
      (window as any).__CODELY_E2E__.setThemeMode(themeMode);
      const { default: React } = await import("/node_modules/.vite/deps/react.js");
      const { default: { createRoot } } = await import("/node_modules/.vite/deps/react-dom_client.js");
      const { default: Capsule } = await import("/src/components/ExecutionCapsule.tsx");
      const { default: Card } = await import("/src/components/TurnTaskProgressCard.tsx");
      const host = document.createElement("div");
      host.id = "progress-comparison";
      host.style.cssText = "position:fixed;top:0;left:0;width:360px;z-index:9999;background:var(--surface-1)";
      document.body.appendChild(host);
      const tasks = [
        { id: "read", text: "读取配置", status: "completed" },
        { id: "edit", text: "更新参数", status: "applied" },
        { id: "test", text: "验证项目", status: "blocked" },
      ];
      createRoot(host).render(React.createElement(React.Fragment, {},
        React.createElement(Capsule, {
          title: "更新配置", language: "zh", isAwaitingChoice: true, replyOptions: [{ label: "保留", value: "keep" }],
        }),
        React.createElement(Card, { tasks, turnStatus: "partial", language: "zh", processFontStyle: {} }),
      ));
    }, mode);
    const panel = page.locator("#progress-comparison");
    const badge = panel.getByTestId("execution-capsule-execution-badge");
    await expect(badge).toHaveCount(0);
    await expect(panel.getByTestId("turn-task-list-toggle")).toContainText("任务清单 · 已完成 1/3");
    await expect(panel.getByTestId("turn-task-list-toggle")).toContainText("已写入 1 · 受阻 1");
    await expect(panel.locator('[data-task-status="applied"]')).toContainText("已写入");
    await expect(panel.locator('[data-task-status="blocked"]')).toContainText("受阻");
    const toggle = panel.getByTestId("turn-task-list-toggle");
    await toggle.hover();
    await toggle.focus();
    await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.press("Space");
    await expect(panel.getByTestId("turn-task-list")).toBeVisible();
    expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  });
}

test("live editing activity appears below the latest model feedback in Capsule", async ({ page }) => {
  await page.goto("/?e2eScenario=execution-capsule-execution-progress");

  const capsule = page.getByTestId("agent-explanation-capsule");
  await expect(capsule).toBeVisible();
  await expect(capsule.getByTestId("capsule-status-label")).toHaveCount(0);
  const guidance = capsule.getByTestId("capsule-guidance-label");
  await expect(capsule).toHaveAttribute("data-activity-kind", "tool");
  await expect(guidance.getByTestId("capsule-primary-feedback")).toHaveText(
    "当前判断：已确认展示层入口，正在核对活动状态与运行身份。",
  );
  await expect(guidance.getByTestId("capsule-secondary-activity")).toHaveText(
    "· 正在修改 src/components/ExecutionCapsule.tsx",
  );
  await expect(guidance).not.toContainText("正在更新当前运行的展示状态");
  const chatScroll = page.locator('[data-testid="chat-scroll-container"]');
  await expect(chatScroll).not.toContainText(
    "当前判断：已确认展示层入口，正在核对活动状态与运行身份。",
  );
  const liveTimeline = page.getByTestId("live-turn-process-timeline");
  await page.getByTestId("live-turn-process-toggle").click();
  await expect(liveTimeline.getByTestId("live-turn-process-details")).toBeVisible();
  await expect(liveTimeline).not.toContainText(
    "当前判断：已确认展示层入口，正在核对活动状态与运行身份。",
  );
  await expect(capsule.getByTestId("capsule-activity-label")).toHaveCount(0);
  await expect(capsule).not.toContainText("**");
});

test("M ignores repeated planning snapshots and retains the actual model feedback", async ({ page }) => {
  await page.goto("/?e2eScenario=execution-capsule-execution-progress");
  await expect(page.getByTestId("agent-explanation-capsule")).toBeVisible();
  const duplicateText = "正在形成计划";

  await page.evaluate((text) => (window as any).__CODELY_E2E__.appendCapsulePhaseSnapshots(text), duplicateText);

  await page.getByTitle("查看模型反馈历史").click();
  const progressPopover = page.getByTestId("effective-progress-popover");
  await expect(progressPopover).toBeVisible();
  await expect(progressPopover.getByRole("heading", { name: "模型反馈历史" })).toBeVisible();
  await expect(progressPopover).not.toContainText(duplicateText);
  const rows = progressPopover.getByTestId("capsule-feedback-row");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("当前判断：已确认展示层入口，正在核对活动状态与运行身份。");
});

test("pure plan execution keeps the runtime checkpoint in the main Capsule without duplicating its task tracker", async ({ page }) => {
  await page.goto("/?e2eScenario=execution-capsule-plan-task-progress");

  await expect(page.getByTestId("execution-capsule-shell")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-plan-badge")).toHaveCount(0);
  const capsule = page.getByTestId("agent-explanation-capsule");
  await expect(capsule).toBeVisible();
  await expect(capsule.getByTestId("capsule-status-label")).toHaveCount(0);
  const guidance = capsule.getByTestId("capsule-guidance-label");
  await expect(guidance.getByTestId("capsule-primary-status")).toHaveText("正在执行");
  await expect(guidance.getByTestId("capsule-secondary-activity")).toHaveText("· 正在修改 src/task-9.ts");
  await expect(capsule.getByTestId("capsule-activity-label")).toHaveCount(0);
  await expect(capsule).not.toContainText("apply_patch");
  await expect.poll(async () => capsule.evaluate(
    (element) => (element.textContent?.match(/src\/task-9\.ts/g) || []).length,
  )).toBe(1);
  await expect(capsule).not.toContainText("阶段：tool_start");
  await expect(page.getByTestId("plan-execution-runtime-progress")).toHaveCount(0);
  await expect(page.getByTestId("plan-task-progress")).toContainText("8/9");
  const progressToggle = page.getByTestId("plan-task-progress-toggle");
  await expect(progressToggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("plan-task-row")).toHaveCount(0);
  await progressToggle.click();
  await expect(page.getByTestId("plan-task-progress")).toContainText("T1: 更新");
  await expect(page.getByTestId("plan-task-progress")).toContainText("T8: 更新");
  await expect(page.getByTestId("plan-task-progress")).toContainText("T9: 更新");
  await progressToggle.click();
  await expect(page.getByTestId("plan-task-progress")).toContainText("8/9");
  await expect(page.getByTestId("plan-task-row")).toHaveCount(0);
});

test("approved child-run activity excludes its parent review pause", async ({ page }) => {
  await page.goto("/?e2eScenario=execution-capsule-plan-task-progress");

  await page.getByTitle("查看模型反馈历史").click();
  const progressPopover = page.getByTestId("effective-progress-popover");
  await expect(progressPopover).toBeVisible();
  await expect(progressPopover.getByTestId("capsule-feedback-empty")).toBeVisible();
  await expect(progressPopover).not.toContainText("apply_patch");
  await expect(progressPopover).not.toContainText("等待审核");
  await expect(progressPopover).not.toContainText("计划产物已物化");
  await expect(progressPopover).not.toContainText("旧审核进度");
});

test("preapproval Plan recovery keeps internal phases and heartbeats out of user UI", async ({ page }) => {
  await openCapsuleScenario(page, "panel-stability");
  await page.evaluate(() => (window as any).__CODELY_E2E__?.showPlanDraftRecovery?.());

  const capsule = page.getByTestId("agent-explanation-capsule");
  await expect(capsule).toBeVisible();
  await expect(capsule.getByTestId("capsule-status-label")).toHaveCount(0);
  await expect(capsule.getByTestId("capsule-guidance-label")).toContainText("计划");
  await expect(capsule).not.toContainText("正在整理已确认信息，生成可审批计划");
  await expect(capsule).not.toContainText("我已读取 tauri.conf.json");
  await expect(capsule).not.toHaveAttribute("data-plan-runtime-phase", /.+/);
  await expect(page.getByTestId("plan-draft-runtime-progress")).toHaveCount(0);
  await expect(page.locator("[data-plan-runtime-phase]")).toHaveCount(0);
  await expect(page.getByTestId("plan-review-capsule")).toHaveCount(0);
  await expect(page.getByTestId("plan-execution-runtime-progress")).toHaveCount(0);
  await page.getByTitle("查看模型反馈历史").click();
  await expect(page.getByTestId("capsule-feedback-empty")).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/Needs rewrite|Drafting|草稿结构不完整|65 秒|隐藏推理正文不会展示|SECRET MODEL REASONING/);
});

test("pending user choice renders only in the global Capsule with its exact action identity", async ({ page }) => {
  await page.goto("/?e2eScenario=awaiting-choice");

  const capsule = page.getByTestId("agent-explanation-capsule");
  await expect(capsule).toBeVisible();
  await expect(capsule).toHaveAttribute("data-action-kind", "user_choice");
  await expect(capsule).toHaveAttribute("data-session-key", "/tmp/e2e-awaiting-choice:999006");
  await expect(capsule).toHaveAttribute("data-turn-id", "e2e-awaiting-choice-turn");
  await expect(capsule).toHaveAttribute("data-run-id", "run-e2e-awaiting-choice");
  await expect(capsule).toHaveAttribute("data-request-id", "request-e2e-awaiting-choice");
  await expect(capsule.getByTestId("execution-capsule-awaiting-choice")).toBeVisible();
  await expect(capsule.getByTestId("execution-capsule-reply-option-0")).toContainText("先修暂停等待选择");
  await expect(page.getByTestId("turn-choice-checkpoint")).toHaveCount(0);
});

test("PlanPanel counts only trusted evidence, not claimed completed checkboxes", async ({ page }) => {
  await page.goto("/?e2eScenario=execution-capsule-strict-evidence-progress");

  await expect(page.getByTestId("execution-capsule-shell")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-plan-badge")).toHaveCount(0);
  await expect(page.getByTestId("plan-task-progress")).toContainText("1/8");
  await page.getByTestId("plan-task-progress-toggle").click();
  await expect(page.getByTestId("plan-task-progress")).toContainText("1.1 修复 useTrendData 回退逻辑");
  await expect(page.getByTestId("plan-task-status").nth(1)).toContainText("待验证");
  await expect(page.getByTestId("plan-task-progress")).not.toContainText("缺少真实执行证据");
});

test("ExecutionCapsule keeps approval buttons visible for a long command with plan tasks", async ({ page }) => {
  await openCapsuleScenario(page, "pending-tool-review");
  await page.evaluate(() => (window as any).__CODELY_E2E__.showPendingToolReviewPrompt());

  await expect(page.getByTestId("execution-capsule-tool-review")).toBeVisible();
  await expect(page.getByTestId("execution-capsule-tool-review")).toContainText("拒绝");
  await expect(page.getByTestId("execution-capsule-tool-review")).toContainText("同时开启本会话自动审查");
  await expect(page.getByTestId("execution-capsule-tool-review")).toContainText("仅批准本次");
  await expect(page.getByTestId("execution-capsule-tool-review-risk")).toContainText("Shell 命令");
  await expect(page.getByTestId("execution-capsule-tool-review-target")).toContainText("printf");
  await expect(page.getByTestId("execution-capsule-tool-review-argument")).toContainText("Created valid icon.png");
  await expect(page.getByTestId("execution-capsule-plan-badge")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-plan-progress")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-current-plan-task")).toHaveCount(0);
});

test("a narrow English review preserves multiline arguments, redaction and action access", async ({ page }) => {
  await page.setViewportSize({ width: 440, height: 690 });
  await openCapsuleScenario(page, "pending-tool-review");
  const prefix = "printf " + "a".repeat(380);
  await page.evaluate(async prefix => {
    (window as any).__CODELY_E2E__.showPendingToolReviewPrompt();
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const { buildToolPermissionActionRequest } = await import("/src/lib/pendingToolReview.ts");
    useAppStore.setState((state: any) => {
      const command = prefix + "\necho --token example-placeholder\necho end";
      const toolCall = {
        ...state.pendingToolCall, arguments: { command }, risk: "destructive",
        shellPermissionDecision: { ...state.pendingToolCall.shellPermissionDecision, command },
      };
      const request = buildToolPermissionActionRequest({ ...state.activeActionRequest, toolCall });
      return {
        config: { ...state.config, language: "en" }, autoApproveTools: true,
        activeActionRequest: request, pendingToolCall: toolCall,
        taskFlow: state.taskFlow.map((block: any) => block.id === state.pendingReviewTaskId
          ? { ...block, target: request.target } : block),
      };
    });
  }, prefix);
  const card = page.getByTestId("execution-capsule-tool-review");
  const detail = card.getByTestId("execution-capsule-tool-review-argument");
  await expect(card).toContainText("Auto Review is on");
  await expect(card).not.toContainText("example-placeholder");
  expect(await detail.textContent()).toBe(prefix + "\necho --token [redacted]\necho end");
  expect((await card.textContent())!.split("printf ")).toHaveLength(2);
  for (const element of [card, detail]) {
    expect(await element.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  await expect(card.getByTestId("execution-capsule-tool-approve-session")).toHaveCount(0);
  const approve = card.getByTestId("execution-capsule-tool-approve-once");
  await approve.scrollIntoViewIfNeeded();
  await expect(approve).toBeInViewport({ ratio: 1 });
  await approve.click({ trial: true });
});

test("Canvas keeps the approval Capsule visible and disables focus during a pending tool review", async ({ page }) => {
  await openCapsuleScenario(page, "pending-tool-review");
  await page.evaluate(() => (window as any).__CODELY_E2E__.showPendingToolReviewPrompt());
  const review = page.getByTestId("execution-capsule-tool-review");
  await expect(review).toBeVisible();
  await page.getByTestId("workbench-surface-menu-button").click();
  await page.getByRole("menuitemradio", { name: "MAIN Canvas", exact: true }).click();
  await expect(page.getByTestId("canvas-focus-toggle")).toBeDisabled();
  await expect(review).toBeInViewport();
  await expect(page.getByTestId("canvas-answer-capsule")).toHaveCount(0);
  await page.getByTestId("workbench-surface-menu-button").click();
  await page.getByRole("menuitemradio", { name: "MAIN", exact: true }).click();
  await expect(review).toBeVisible();
});

test("an auto-reviewed destructive command adapts to the pane and discloses the command once", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 2048, height: 960 });
  await openCapsuleScenario(page, "pending-tool-review");
  // Render a pending request through the fixture only. Never submit it.
  const command = 'rm -rf .tmp_syntaxcheck && ls -la | grep tmp_syntaxcheck || echo "CLEANED"';
  await page.evaluate(async (command) => {
    const bridge = (window as any).__CODELY_E2E__;
    bridge.showPendingToolReviewPrompt();
    bridge.setThemeMode("light");
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    useAppStore.setState((state: any) => ({
      autoApproveTools: true,
      autoApproveToolScopes: ["shell"],
      activeActionRequest: { ...state.activeActionRequest, risk: "destructive", target: command },
      pendingToolCall: {
        ...state.pendingToolCall, risk: "destructive", arguments: { command },
        shellPermissionDecision: { ...state.pendingToolCall.shellPermissionDecision, command, riskLevel: "high" },
      },
      taskFlow: state.taskFlow.map((block: any) => block.id === state.pendingReviewTaskId
        ? { ...block, target: command } : block),
    }));
  }, command);
  const review = page.getByTestId("execution-capsule-tool-review");
  const capsule = page.getByTestId("agent-explanation-capsule");
  const detail = review.getByTestId("execution-capsule-tool-review-argument");
  const risk = review.getByTestId("execution-capsule-tool-review-risk");
  const capture = async (name: string) => {
    await capsule.screenshot({ path: testInfo.outputPath(name + ".png"), animations: "disabled" });
  };
  await expect(detail).toHaveText(command);
  await capture("wide-approval");
  const bar = (await page.getByTestId("composer-shell").boundingBox())!;
  const wide = (await capsule.boundingBox())!;
  expect(bar.width).toBeCloseTo(736, 0);
  expect(wide.width).toBeCloseTo(bar.width, 0);
  expect(wide.x).toBeCloseTo(bar.x, 0);
  await expect(review.getByTestId("execution-capsule-tool-review-reason")).toContainText("自动审查已开启");
  await expect(risk).toContainText("破坏性操作");
  await expect(review.getByTestId("execution-capsule-tool-approve-session")).toHaveCount(0);
  await expect(review.getByTestId("execution-capsule-tool-approve-once")).toBeVisible();
  expect((await capsule.textContent())!.split(command)).toHaveLength(2);
  const layout = () => review.evaluate(element => {
    const shell = element.closest("[data-testid='execution-capsule-shell']")!;
    const box = element.getBoundingClientRect();
    const risk = element.querySelector("[data-testid='execution-capsule-tool-review-risk']")!.getBoundingClientRect();
    const details = element.querySelector("[data-testid='execution-capsule-tool-review-argument']")!.getBoundingClientRect();
    return {
      fullWidth: Math.abs(box.width - shell.clientWidth) < 2,
      columns: details.left >= risk.right,
      fits: element.scrollWidth <= element.clientWidth && box.left >= 0 && box.right <= window.innerWidth,
    };
  });
  await expect.poll(layout).toEqual({ fullWidth: true, columns: true, fits: true });
  // Change only the available chat width, keeping the same viewport and review identity.
  await page.locator('[data-workbench-panel="chat"]').evaluate(el => {
    (el as HTMLElement).style.setProperty("--chat-content-width", "540px");
  });
  await expect.poll(layout).toEqual({ fullWidth: true, columns: false, fits: true });
  await capture("narrow-approval");
  await expect(detail).toHaveText(command);
  expect(await page.evaluate(() => (window as any).__CODELY_E2E__.events.filter(
    (e: any) => e.type === "pending_tool_review_resolved",
  ))).toEqual([]);
});

for (const width of [1440, 640]) {
  for (const appearance of ["light", "dark", "black"] as const) {
    test(`tool approval review fills its pane and stays left aligned: ${appearance} ${width}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 960 });
      await openCapsuleScenario(page, "pending-tool-review");
      await page.evaluate(async (mode) => {
        const bridge = (window as any).__CODELY_E2E__;
        bridge?.showPendingToolReviewPrompt?.();
        bridge?.setThemeMode?.(mode);
        // Keep the real, identity-matched pending review; a short command exposes
        // the intrinsic-width body that long command text previously concealed.
        const { useAppStore } = await import("/src/store/useAppStore.ts");
        const command = "printf --help";
        useAppStore.setState((state: any) => ({
          activeActionRequest: { ...state.activeActionRequest, target: command },
          pendingToolCall: {
            ...state.pendingToolCall,
            arguments: { ...state.pendingToolCall.arguments, command },
            shellPermissionDecision: { ...state.pendingToolCall.shellPermissionDecision, command },
          },
          taskFlow: state.taskFlow.map((block: any) => block.id === state.pendingReviewTaskId
            ? { ...block, target: command }
            : block),
        }));
      }, appearance);

      const review = page.getByTestId("execution-capsule-tool-review");
      await expect(review).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-theme", appearance);
      await expect.poll(async () => review.evaluate((element) => {
        const card = element.getBoundingClientRect();
        const shell = element.closest("[data-testid='execution-capsule-shell']")!.getBoundingClientRect();
        const target = element.querySelector("[data-testid='execution-capsule-tool-review-target']")!.getBoundingClientRect();
        return {
          fillsPane: Math.abs(card.left - shell.left) <= 1 && Math.abs(card.right - shell.right) <= 1,
          // The breakpoint is measured on the Capsule before its content padding.
          readableTarget: target.width >= card.width * (element.closest(".agent-explanation-capsule")!.clientWidth >= 720 ? 0.6 : 0.85),
          withinViewport: card.left >= 0 && card.right <= window.innerWidth,
          noHorizontalOverflow: element.scrollWidth <= element.clientWidth,
        };
      })).toEqual({ fillsPane: true, readableTarget: true, withinViewport: true, noHorizontalOverflow: true });
      for (const field of [
        review,
        // This fixture supplies the tool-specific explanation in place of the generic prompt.
        review.getByTestId("execution-capsule-tool-review-reason"),
        page.getByTestId("execution-capsule-tool-review-risk"),
        page.getByTestId("execution-capsule-tool-review-name"),
        page.getByTestId("execution-capsule-tool-review-target"),
        page.getByTestId("execution-capsule-tool-review-argument"),
      ]) {
        await expect(field).toHaveCSS("text-align", "left");
      }
      await expect(page.getByTestId("execution-capsule-tool-review-argument")).toHaveText("printf --help");
      expect((await review.textContent())!.split("printf --help")).toHaveLength(2);
      const captureReview = async (section: string) => {
        const screenshotPath = testInfo.outputPath(`approval-review-${appearance}-${width}-${section}.png`);
        await page.getByTestId("agent-explanation-capsule").screenshot({ path: screenshotPath });
        await testInfo.attach(`approval-review-${appearance}-${width}-${section}`, { path: screenshotPath, contentType: "image/png" });
      };
      await captureReview("content");
      for (const button of [
        page.getByTestId("execution-capsule-tool-cancel-turn"),
        review.getByRole("button", { name: "拒绝", exact: true }),
        page.getByTestId("capsule-auto-review"),
        page.getByTestId("execution-capsule-tool-approve-once"),
      ]) {
        // The existing Capsule owns a vertical scroll area on small windows.
        // Review actions must remain reachable inside that area after wrapping.
        await button.scrollIntoViewIfNeeded();
        await expect(button).toBeInViewport({ ratio: 1 });
        // Check hit testing without granting, denying, or stopping the pending request.
        await button.click({ trial: true });
        const bounds = await button.boundingBox();
        const card = await review.boundingBox();
        expect(bounds!.x).toBeGreaterThanOrEqual(card!.x);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(card!.x + card!.width);
      }
      await captureReview("actions");
    });
  }
}

for (const review of ["shell", "file", "restored shell", "desktop"] as const) {
  test(`pending ${review} review can cancel the real App Turn without executing its tool`, async ({ page }) => {
    await installTauriSessionPersistenceMock(page, true);
    await openCapsuleScenario(page, review === "file" ? "orphan-pending-review" : "pending-tool-review");
    const identity = await page.evaluate(async (kind) => {
      const bridge = (window as any).__CODELY_E2E__;
      if (kind !== "file") bridge?.showPendingToolReviewPrompt?.();
      else bridge?.showOrphanPendingReviewPrompt?.();
      const { useAppStore } = await import("/src/store/useAppStore.ts");
      if (kind === "restored shell") useAppStore.setState({ pendingReviewResolve: null });
      if (kind === "desktop") {
        const { buildToolPermissionActionRequest } = await import("/src/lib/pendingToolReview.ts");
        useAppStore.setState((state: any) => {
          const toolCall = { toolCallId: state.pendingToolCall.toolCallId, name: "computer_use", risk: "desktop_control",
            arguments: { app_name: "Unity", actions: "activate\npress: Enter", checks: "dialog: hidden" } };
          const request = buildToolPermissionActionRequest({ ...state.activeActionRequest, toolCall });
          return { activeActionRequest: request, pendingToolCall: toolCall, autoApproveTools: true, abortController: new AbortController(),
            taskFlow: state.taskFlow.map((block: any) => block.id === state.pendingReviewTaskId
              ? { ...block, toolName: "computer_use", target: request.target } : block) };
        });
      }
      const state = useAppStore.getState();
      return { turnId: state.currentTurnId, requestId: state.activeActionRequest?.requestId };
    }, review);
    const card = page.getByTestId("execution-capsule-tool-review");
    await expect(card).toBeVisible();
    if (review === "desktop") {
      for (const mode of ["light", "dark", "black"]) {
        await page.evaluate(appearance => (window as any).__CODELY_E2E__?.setThemeMode?.(appearance), mode);
        await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
        await expect(card.getByText("这次操作会控制真实桌面应用，需要单独批准。")).toBeVisible();
        await expect(page.getByTestId("execution-capsule-tool-review-target")).toContainText("Unity");
        await expect(page.getByTestId("execution-capsule-tool-review-argument")).toContainText("press: Enter");
        await expect(page.getByTestId("execution-capsule-tool-review-argument")).toContainText("dialog: hidden");
        await expect(page.getByTestId("execution-capsule-tool-approve-once")).toHaveText("仅批准这次操作");
        await expect(page.getByTestId("execution-capsule-tool-approve-session")).toHaveCount(0);
      }
    }
    await expect(page.getByTestId("composer-stop-button")).toHaveCount(0);
    const cancel = card.getByRole("button", { name: "结束本轮", exact: true });
    await expect(cancel).toBeVisible();
    await cancel.click();

    await expect.poll(async () => page.evaluate(async (turnId) => {
      const { useAppStore } = await import("/src/store/useAppStore.ts");
      const state = useAppStore.getState();
      const turn = state.conversationTurns.find((item: any) => item.id === turnId);
      return {
        outcome: turn?.runtimeOutcome?.resultKind,
        status: turn?.status,
        agentStatus: state.agentStatus,
        generating: state.isGenerating,
        pendingRequest: state.activeActionRequest,
        pendingTask: state.pendingReviewTaskId,
        pendingCall: state.pendingToolCall,
        pendingResolver: state.pendingReviewResolve !== null,
        nativeExecutions: (window as any).__REVIEW_CANCEL_NATIVE_EXECUTIONS__,
        finalCount: state.taskFlow.filter((item: any) => item.turnId === turnId && item.visibility === "assistant_final").length,
        conclusionCount: state.runtimeEvents.filter((item: any) => item.turnId === turnId && item.type === "turn.completed" && item.resultKind === "canceled").length,
      };
    }, identity.turnId)).toEqual({
      outcome: "canceled", status: "done", agentStatus: "idle", generating: false,
      pendingRequest: null, pendingTask: null, pendingCall: null, pendingResolver: false,
      nativeExecutions: [], finalCount: 1, conclusionCount: 1,
    });
    await expect(card).toHaveCount(0);
    const history = page.getByTestId("chat-scroll-container");
    await expect(history.getByTestId("action-card-pending-icon")).toHaveCount(0);
    await expect(history.getByRole("button", { name: /^(拒绝|允许一次|允许执行|仅批准这次操作)$/ })).toHaveCount(0);
    if (review === "shell") await expect(history.getByText("审批已结束", { exact: true })).toBeVisible();
  });
}

for (const replacement of ["request", "session"] as const) {
  test(`a stale review cancel click cannot stop a replacement ${replacement}`, async ({ page }) => {
    await installTauriSessionPersistenceMock(page);
    await openCapsuleScenario(page, "pending-tool-review");
    await page.evaluate(() => (window as any).__CODELY_E2E__?.showPendingToolReviewPrompt?.());
    await expect(page.getByTestId("execution-capsule-tool-cancel-turn")).toBeVisible();
    const result = await page.evaluate(async (drift) => {
      const { useAppStore } = await import("/src/store/useAppStore.ts");
      const state = useAppStore.getState();
      const originalStop = state.stopGeneration;
      let stopCalls = 0;
      let captureClicks = 0;
      useAppStore.setState({ stopGeneration: () => { stopCalls++; originalStop(); } });
      const button = document.querySelector<HTMLElement>("[data-testid='execution-capsule-tool-cancel-turn']")!;
      button.addEventListener("click", () => {
        captureClicks++;
        if (drift === "request") {
          (window as any).__CODELY_E2E__?.rotatePendingToolReviewIdentity?.();
        } else {
          // Exercise the transition where the Session changed while the old
          // ActionRequest is still present, before the next UI projection.
          useAppStore.setState({ currentSessionId: Number(state.currentSessionId) + 1 });
        }
      }, { capture: true, once: true });
      button.click();
      const after = useAppStore.getState();
      return {
        captureClicks, stopCalls,
        originalRequestId: state.activeActionRequest?.requestId,
        currentRequestId: after.activeActionRequest?.requestId,
        pendingTask: after.pendingReviewTaskId,
        originalPendingTask: state.pendingReviewTaskId,
        pendingCall: !!after.pendingToolCall,
        pendingResolver: !!after.pendingReviewResolve,
        status: after.conversationTurns.find((turn: any) => turn.id === state.currentTurnId)?.status,
        terminalCount: after.runtimeEvents.filter((event: any) => event.turnId === state.currentTurnId && event.type === "turn.completed").length,
      };
    }, replacement);
    expect(result.captureClicks).toBe(1);
    expect(result.stopCalls).toBe(0);
    expect(result.pendingTask).toBe(result.originalPendingTask);
    expect(result.pendingCall).toBe(true);
    expect(result.pendingResolver).toBe(true);
    expect(result.status).toBe("awaiting_approval");
    expect(result.terminalCount).toBe(0);
    if (replacement === "request") expect(result.currentRequestId).not.toBe(result.originalRequestId);
    else expect(result.currentRequestId).toBe(result.originalRequestId);
  });
}

test("destructive approval shows exact risk and target and cannot enable session approval", async ({ page }) => {
  await openCapsuleScenario(page, "pending-tool-review");
  await page.evaluate(() => {
    (window as any).__CODELY_E2E__?.showPendingToolReviewPrompt?.();
    (window as any).__CODELY_E2E__?.makePendingToolReviewDestructive?.();
  });

  const identity = await page.evaluate(() =>
    (window as any).__CODELY_E2E__?.getPendingToolReviewIdentity?.() as PermissionIdentity | null
  );
  expect(identity).not.toBeNull();
  await expect(page.getByTestId("execution-capsule-tool-review-risk")).toContainText("破坏性操作");
  await expect(page.getByTestId("execution-capsule-tool-review-target")).toContainText("DELETE FROM users WHERE id = 42");
  await expect(page.getByTestId("execution-capsule-tool-approve-session")).toHaveCount(0);
  await expect(page.getByTestId("action-card-approve-session")).toHaveCount(0);
  await expect(page.getByTestId("action-card-auto-approve")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-tool-approve-once")).toBeVisible();

  await page.evaluate(
    (exactIdentity) =>
      (window as any).__CODELY_E2E__?.resolvePendingToolReviewWithIdentity?.("approve_session", exactIdentity),
    identity,
  );
  await expect(page.getByTestId("execution-capsule-tool-review")).toBeVisible();
});

test("explicit manual command approval suppresses session automation and keeps once and End Turn available", async ({ page }) => {
  await openCapsuleScenario(page, "pending-tool-review");
  await page.evaluate(async () => {
    (window as any).__CODELY_E2E__?.showPendingToolReviewPrompt?.();
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    useAppStore.setState((state: any) => ({
      activeActionRequest: { ...state.activeActionRequest, risk: "shell", approvalRequiredCapability: "command" },
      pendingToolCall: { ...state.pendingToolCall, risk: "shell", approvalRequiredCapability: "command" },
    }));
  });
  await expect(page.getByTestId("execution-capsule-tool-review-risk")).toContainText("Shell 命令");
  await expect(page.getByTestId("execution-capsule-required-human-review")).toContainText("逐次单独批准");
  await expect(page.getByText("本轮要求逐次单独审批", { exact: true })).toBeVisible();
  await expect(page.getByTestId("execution-capsule-tool-approve-session")).toHaveCount(0);
  await expect(page.getByTestId("action-card-approve-session")).toHaveCount(0);
  await expect(page.getByTestId("action-card-auto-approve")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-tool-approve-once")).toBeEnabled();
  await expect(page.getByTestId("execution-capsule-tool-cancel-turn")).toBeEnabled();
  const identity = await page.evaluate(() => (window as any).__CODELY_E2E__?.getPendingToolReviewIdentity?.());
  await page.evaluate(exactIdentity => (window as any).__CODELY_E2E__?.resolvePendingToolReviewWithIdentity?.("approve_session", exactIdentity), identity);
  await expect(page.getByTestId("execution-capsule-tool-review")).toBeVisible();
  const unchanged = await page.evaluate(() => {
    const bridge = (window as any).__CODELY_E2E__;
    return { autoReview: bridge.getSnapshot().autoApproveTools, resolutions: bridge.events.filter((event: any) => event.type === "pending_tool_review_resolved").length };
  });
  expect(unchanged).toEqual({ autoReview: false, resolutions: 0 });
  await page.getByTestId("execution-capsule-tool-approve-once").click();
  await expect.poll(async () => page.evaluate(() => {
    const bridge = (window as any).__CODELY_E2E__;
    const events = bridge.events.filter((event: any) => event.type === "pending_tool_review_resolved");
    return { autoReview: bridge.getSnapshot().autoApproveTools, actions: events.map((event: any) => event.decision?.action) };
  })).toEqual({ autoReview: false, actions: ["accept"] });
});

for (const risk of ["destructive", "explicit-command"] as const) {
  test(`Composer Auto Review leaves the pending ${risk} command for explicit approval`, async ({ page }) => {
    await openCapsuleScenario(page, "pending-tool-review");
    await page.evaluate(async (review) => {
      (window as any).__CODELY_E2E__.showPendingToolReviewPrompt();
      const { useAppStore } = await import("/src/store/useAppStore.ts");
      const state = useAppStore.getState();
      const override = review === "destructive"
        ? { risk: "destructive" as const }
        : { risk: "shell" as const, approvalRequiredCapability: "command" as const };
      useAppStore.setState({
        activeActionRequest: { ...state.activeActionRequest, ...override },
        pendingToolCall: { ...state.pendingToolCall, ...override },
      });
      const tauri = (window as any).__TAURI_INTERNALS__;
      const invoke = tauri.invoke;
      tauri.invoke = (command: string, ...args: unknown[]) => command === "plugin:dialog|ask" || command === "plugin:dialog|message"
        ? Promise.resolve(true)
        : invoke.call(tauri, command, ...args);
    }, risk);
    page.once("dialog", (dialog) => dialog.accept());

    const toggle = page.getByTestId("composer-auto-review-toggle");
    const card = page.getByTestId("execution-capsule-tool-review");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(card).toBeVisible();
    if (risk === "destructive") {
      await expect(card.getByTestId("execution-capsule-tool-review-reason")).toContainText("需要单独批准");
      await page.getByTestId("action-card-show-review").click();
      await expect(page.getByTestId("action-card-review-reason")).toContainText("需要单独批准");
    }
    await toggle.click();
    await page.getByTestId("composer-permissions-auto").click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(card).toBeVisible();
    await expect(page.getByTestId("execution-capsule-tool-approve-session")).toHaveCount(0);

    const results = () => page.evaluate(() => (window as any).__CODELY_E2E__.events
      .filter((event: any) => event.type === "pending_tool_review_resolved")
      .map((event: any) => event.decision?.action));
    expect(await results()).toEqual([]);
    await page.getByTestId("execution-capsule-tool-approve-once").click();
    await expect.poll(results).toEqual(["accept"]);
  });
}

test("an eligible action-card toggle explicitly approves its own pending request", async ({ page }) => {
  await showExactPendingToolReview(page);
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    const state = useAppStore.getState();
    const toolName = "browser_evaluate";
    const target = "https://fixture.invalid";
    useAppStore.setState({
      activeActionRequest: { ...state.activeActionRequest, toolName, target, risk: "browser_control" },
      pendingToolCall: { ...state.pendingToolCall, name: toolName, arguments: { url: target }, risk: "browser_control", shellPermissionDecision: undefined },
      taskFlow: state.taskFlow.map((block: any) => block.id === state.pendingReviewTaskId
        ? { ...block, toolName, target, shellPermissionDecision: undefined } : block),
    });
  });
  await page.getByTestId("action-card-show-review").click();
  await page.getByTestId("action-card-auto-approve").getByRole("switch").click();
  await expect(page.getByTestId("composer-auto-review-toggle")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => page.evaluate(() => (window as any).__CODELY_E2E__.events
    .filter((event: any) => event.type === "pending_tool_review_resolved")
    .map((event: any) => event.decision?.action))).toEqual(["accept"]);
});

test("pending run_command badge uses theme colors and keeps an accessible icon contrast", async ({ page }) => {
  await showExactPendingToolReview(page);
  const badge = page.getByTestId("action-card-pending-icon");
  await expect(badge).toBeVisible();
  for (const mode of ["light", "dark", "black"] as const) {
    await page.evaluate((themeMode) => (window as any).__CODELY_E2E__.setThemeMode(themeMode), mode);
    await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
    const contrast = await badge.evaluate((element) => {
      const svg = element.querySelector("svg");
      if (!svg) throw new Error("Missing command icon");
      const luminance = (color: string) => {
        const channels = color.match(/\d+/g)?.map((value) => Number(value) / 255);
        if (channels?.length !== 3) throw new Error(`Expected an opaque RGB color, received ${color}`);
        const [red, green, blue] = channels.map((channel) => channel <= 0.04045
          ? channel / 12.92
          : ((channel + 0.055) / 1.055) ** 2.4);
        return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      };
      const badgeStyle = getComputedStyle(element);
      const background = luminance(badgeStyle.backgroundColor);
      const foreground = luminance(getComputedStyle(svg).stroke);
      return (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
    });
    expect(contrast, mode).toBeGreaterThanOrEqual(3);
  }
});

type PermissionIdentity = {
  sessionKey: string;
  turnId: string;
  runId: string;
  requestId: string;
  taskId: number;
};

async function showExactPendingToolReview(page: Page): Promise<PermissionIdentity> {
  await openCapsuleScenario(page, "pending-tool-review");
  await page.evaluate(() => (window as any).__CODELY_E2E__?.showPendingToolReviewPrompt?.());
  const capsule = page.getByTestId("execution-capsule-shell");
  await expect(page.getByTestId("execution-capsule-tool-review")).toBeVisible();
  const identity = await page.evaluate(() =>
    (window as any).__CODELY_E2E__?.getPendingToolReviewIdentity?.() as PermissionIdentity | null
  );
  expect(identity).not.toBeNull();
  await expect(capsule).toHaveAttribute("data-session-key", identity!.sessionKey);
  await expect(capsule).toHaveAttribute("data-turn-id", identity!.turnId);
  await expect(capsule).toHaveAttribute("data-run-id", identity!.runId);
  await expect(capsule).toHaveAttribute("data-request-id", identity!.requestId);
  await expect(capsule).toHaveAttribute("data-task-id", String(identity!.taskId));
  return identity!;
}

for (const action of ["approve_once", "approve_session", "reject"] as const) {
  test(`stale ${action} permission identity cannot resolve a replacement request`, async ({ page }) => {
    const staleIdentity = await showExactPendingToolReview(page);
    const replacementIdentity = await page.evaluate(() =>
      (window as any).__CODELY_E2E__?.rotatePendingToolReviewIdentity?.() as PermissionIdentity
    );

    await page.evaluate(
      ({ staleAction, identity }) =>
        (window as any).__CODELY_E2E__?.resolvePendingToolReviewWithIdentity?.(staleAction, identity),
      { staleAction: action, identity: staleIdentity },
    );

    await expect.poll(async () => page.evaluate(() => {
      const bridge = (window as any).__CODELY_E2E__;
      const snapshot = bridge?.getSnapshot?.();
      return {
        pendingReviewTaskId: snapshot?.pendingReviewTaskId ?? null,
        autoApproveTools: snapshot?.autoApproveTools ?? null,
        resolvedEvents: (bridge?.events || []).filter((event: { type?: string }) =>
          event.type === "pending_tool_review_resolved"
        ).length,
        identity: bridge?.getPendingToolReviewIdentity?.() ?? null,
      };
    })).toEqual({
      pendingReviewTaskId: replacementIdentity.taskId,
      autoApproveTools: false,
      resolvedEvents: 0,
      identity: replacementIdentity,
    });

    const capsule = page.getByTestId("execution-capsule-shell");
    await expect(capsule).toHaveAttribute("data-run-id", replacementIdentity.runId);
    await expect(capsule).toHaveAttribute("data-request-id", replacementIdentity.requestId);
  });
}

test("Capsule keeps review and end controls separate from chat task progress", async ({ page }) => {
  await openCapsuleScenario(page, "pending-tool-review");
  await page.evaluate(() => (window as any).__CODELY_E2E__?.showPendingToolReviewPrompt?.());

  await expect(page.getByTestId("execution-capsule-tool-review")).toBeVisible();
  await expect(page.getByTitle("任务跟踪")).toHaveCount(0);
  await expect(page.getByTestId("tasks-progress-popover")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-current-plan-task")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-plan-badge")).toHaveCount(0);
  const stop = page.getByTestId("execution-capsule-tool-cancel-turn");
  await expect(stop).toHaveText("结束本轮");
  await expect(page.getByRole("button", { name: "拒绝", exact: true })).toHaveCount(1);
  await expect(page.getByTestId("action-card-show-review")).toBeVisible();
  await expect(stop).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const endColor = await stop.evaluate(el => getComputedStyle(el).color);
  expect(["rgb(176, 31, 50)", "rgb(255, 155, 165)"]).toContain(endColor);
  await expect(stop).toHaveAccessibleName("结束本轮");
  await stop.hover();
  const tooltip = page.getByRole("tooltip");
  await expect(tooltip).toHaveText("结束本轮，当前工具请求不会获批。");
  const hint = (await tooltip.boundingBox())!;
  const decision = (await page.getByTestId("execution-capsule-tool-review").locator(".capsule-pair").boundingBox())!;
  expect(hint.x + hint.width).toBeLessThan(decision.x);
  expect(hint.y).toBeGreaterThanOrEqual((await stop.boundingBox())!.y);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  const scope = page.getByTestId("capsule-auto-review");
  await scope.focus();
  await page.keyboard.press("Tab");
  await expect(stop).toBeFocused();
  await expect(stop).toHaveAccessibleDescription("结束本轮，当前工具请求不会获批。");
  await expect(scope).not.toBeChecked();
  await scope.check();
  await expect(page.getByTestId("execution-capsule-tool-approve-session")).toHaveText("开启自动审查并批准");
  await expect(page.getByTestId("execution-capsule-tool-approve-once")).toHaveCount(0);

  await expect(page.getByTestId("capsule-status-label")).toHaveText("等待权限");
  await expect(page.getByTestId("execution-capsule-tool-review-name")).toContainText("run_command");
  await expect(page.getByTestId("agent-explanation-capsule")).not.toContainText("阶段：waiting_review");
  await expect(page.getByTestId("plan-execution-runtime-progress")).toHaveCount(0);
});

test("review actions wrap in the reading pane without clipping long English consent or shrinking Stop", async ({ page }) => {
  await openCapsuleScenario(page, "pending-tool-review");
  await page.evaluate(async () => {
    (window as any).__CODELY_E2E__.showPendingToolReviewPrompt();
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    useAppStore.setState(state => ({ config: { ...state.config, language: "en" } }));
  });
  const capsule = page.getByTestId("agent-explanation-capsule");
  const stop = page.getByTestId("execution-capsule-tool-cancel-turn");
  await expect(stop).toHaveAccessibleName("End Turn");
  await expect(stop).toHaveCSS("border-radius", "8px");
  await expect(stop).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.getByTestId("capsule-auto-review").check();
  await page.addStyleTag({ content: `
    .agent-explanation-capsule { width: var(--test-pane) !important; max-width: none !important; transition: none; }
    .agent-explanation-capsule .execution-capsule-controls { font-size: 18px !important; }
  ` });
  for (const width of [280, 320, 344, 480, 535, 880, 960]) {
    const metrics = await capsule.evaluate((el, size) => {
      el.style.setProperty("--test-pane", size + "px");
      const scroll = el.querySelector(".agent-explanation-scroll-container")!;
      const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>(".capsule-actions button"));
      const bounds = buttons.map(item => item.getBoundingClientRect());
      const box = el.getBoundingClientRect();
      return {
        width: box.width,
        labeledHitArea: bounds[0].width > 72 && bounds[0].height >= 36,
        overflow: [scroll, ...buttons].some(node => node.scrollWidth > node.clientWidth + 1),
        fits: bounds.every(r => r.left >= box.left && r.right <= box.right),
        distinct: bounds.every((a, i) => bounds.slice(i + 1).every(b =>
          a.right <= b.left || a.bottom <= b.top || b.right <= a.left || b.bottom <= a.top)),
      };
    }, width);
    expect(metrics).toEqual({ width, labeledHitArea: true, overflow: false, fits: true, distinct: true });
    await expect(stop).toHaveText("End Turn");
    await expect(page.getByTestId("execution-capsule-tool-approve-session")).toHaveText("Enable Auto Review and approve");
  }
});

test("ExecutionCapsule renders approval controls from pendingToolCall when the pending tool card is missing", async ({ page }) => {
  await openCapsuleScenario(page, "orphan-pending-review");

  await expect.poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().agentStatus ?? null)).toBe("idle");
  await expect(page.getByTestId("execution-capsule-shell")).toHaveCount(0);

  await page.evaluate(() => (window as any).__CODELY_E2E__?.showOrphanPendingReviewPrompt?.());
  await expect(page.getByTestId("execution-capsule-tool-review")).toBeVisible();
  await expect(page.getByTestId("execution-capsule-tool-review")).toContainText("仅批准本次");
  await expect(page.getByTestId("execution-capsule-tool-review-target")).toContainText("SnakeController.cs");

  await page.getByTestId("execution-capsule-tool-approve-once").click();
  await expect
    .poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().pendingReviewTaskId ?? null))
    .toBeNull();
});

test("a second permission request owned by a child run stays in the global Capsule", async ({ page }) => {
  await openCapsuleScenario(page, "panel-stability");
  await page.evaluate(() => (window as any).__CODELY_E2E__?.showChildRunToolApprovalPrompt?.());

  const capsule = page.getByTestId("agent-explanation-capsule");
  await expect(capsule).toHaveAttribute("data-action-kind", "tool_permission");
  await expect(capsule).toHaveAttribute("data-run-id", /-child$/);
  await expect(page.getByTestId("execution-capsule-tool-review")).toBeVisible();
  await expect(page.getByTestId("execution-capsule-tool-approve-once")).toBeVisible();
});

async function prepareFormalPlanReview(
  page: Page,
  options: { runId?: string; requestId?: string; reset?: boolean } = {},
) {
  const runId = options.runId || "run-e2e-plan-review";
  const requestId = options.requestId || "request-e2e-plan-review";
  await page.evaluate(
    ({ nextRunId, nextRequestId }) => (window as any).__CODELY_E2E__?.setExecutionCapsuleIdentity?.(
      nextRunId,
      nextRequestId,
    ),
    { nextRunId: runId, nextRequestId: requestId },
  );
  if (options.reset !== false) {
    await page.evaluate(() => (window as any).__CODELY_E2E__?.resetPlanApprovalPrompt?.());
  }

  await expect(page.getByTestId("execution-capsule-shell")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-tool-review")).toHaveCount(0);
  await expect(page.getByTestId("plan-review-capsule")).toBeVisible();
  await expect(page.getByTestId("plan-review-panel")).toBeVisible();
  await expect(page.getByTestId("plan-review-capsule-approve")).toBeVisible();
}

async function installTauriSessionPersistenceMock(page: Page, trackNativeExecution = false) {
  await page.addInitScript((trackNative) => {
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener: () => {} };
    const internals = ((window as any).__TAURI_INTERNALS__ ??= {});
    let callbackId = 0;
    internals.transformCallback ??= () => ++callbackId;
    internals.unregisterCallback ??= () => {};
    internals.metadata ??= {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" },
    };
    const calls: string[] = [];
    if (trackNative) (window as any).__REVIEW_CANCEL_NATIVE_EXECUTIONS__ = calls;
    internals.invoke = async (cmd: string, args?: Record<string, unknown>) => {
      if (trackNative && ["run_command", "exec_command", "execute_command", "computer_use", "write_file", "write_file_create_new", "write_file_atomic", "apply_patch", "delete_workspace_path"].includes(cmd)) {
        calls.push(cmd);
        throw new Error("Pending tool must never execute during cancellation");
      }
      if (cmd === "plugin:event|listen") return 1;
      if (cmd === "plugin:event|unlisten") return null;
      if (cmd === "get_system_memory") return { total_gb: 32, available_gb: 24 };
      if (cmd === "save_project_session") return args?.session ?? null;
      if (["list_project_sessions", "list_all_session_snapshots", "list_legacy_session_files", "rebuild_project_sessions_index", "discover_personal_agent_skills"].includes(cmd)) return [];
      return null;
    };
  }, trackNativeExecution);
}

test("typed Plan review Capsule preserves the exact request and artifact identity", async ({ page }) => {
  await openCapsuleScenario(page, "panel-stability");
  await prepareFormalPlanReview(page, {
    runId: "run-e2e-plan-review",
    requestId: "request-e2e-plan-review",
    reset: false,
  });

  await expect(page.getByTestId("plan-review-panel")).toContainText("ExecutionCapsule 面板稳定设计");
  const capsule = page.getByTestId("plan-review-capsule");
  await expect(capsule).toHaveAttribute("data-action-kind", "plan_review");
  await expect(capsule).toHaveAttribute("data-turn-id", "e2e-execution-capsule-panel-stability-turn");
  await expect(capsule).toHaveAttribute("data-run-id", "run-e2e-plan-review");
  await expect(capsule).toHaveAttribute("data-request-id", "request-e2e-plan-review");
  await expect(capsule).toHaveAttribute("data-plan-revision", "1");
  await expect(capsule).toHaveAttribute("data-artifact-hash", /.+/);
  await expect(capsule.getByTestId("plan-review-capsule-approve")).toHaveText("审阅计划");
  await expect(page.getByTestId("plan-review-panel").getByTestId("plan-approve-button")).toHaveCount(0);
  const milestone = page.locator(
    '[data-testid="assistant-update"][data-turn-id="e2e-execution-capsule-panel-stability-turn"]',
  );
  await expect(milestone).toBeVisible();
  await expect(milestone).toContainText("实施计划已准备好");
  await expect(milestone).toContainText("根本原因");
  const milestoneTypography = await milestone.evaluate((element) => {
    const markdown = element.querySelector<HTMLElement>("[data-markdown-presentation]");
    const heading = element.querySelector<HTMLElement>("[data-markdown-heading-level]");
    const strong = element.querySelector<HTMLElement>("strong");
    return {
      presentation: markdown?.dataset.markdownPresentation || "",
      headingWeight: heading ? Number(getComputedStyle(heading).fontWeight) : 0,
      headingSize: heading ? Number.parseFloat(getComputedStyle(heading).fontSize) : 0,
      strongWeight: strong ? Number(getComputedStyle(strong).fontWeight) : 0,
    };
  });
  expect(milestoneTypography.presentation).toBe("assistant_update");
  expect(milestoneTypography.headingWeight).toBeLessThanOrEqual(500);
  expect(milestoneTypography.headingSize).toBeLessThanOrEqual(20);
  if (milestoneTypography.strongWeight > 0) {
    expect(milestoneTypography.strongWeight).toBeLessThanOrEqual(500);
  }
  await expect
    .poll(async () => page.evaluate(() => {
      const event = [...((window as any).__CODELY_E2E__?.events || [])]
        .reverse()
        .find((item: { type?: string }) => item.type === "execution_capsule_identity");
      return event
        ? { runId: event.runId, requestId: event.requestId, turnId: event.turnId }
        : null;
    }))
    .toEqual({
      runId: "run-e2e-plan-review",
      requestId: "request-e2e-plan-review",
      turnId: "e2e-execution-capsule-panel-stability-turn",
    });
});

test("pending Plan review makes Composer Queue-only and Enter cannot start a second Run", async ({ page }) => {
  await installTauriSessionPersistenceMock(page);
  await openCapsuleScenario(page, "panel-stability");
  await prepareFormalPlanReview(page, { reset: false });

  const textarea = page.getByTestId("composer-textarea");
  const queuedInstruction = "把验证步骤补充到下一回合，但不要打断当前计划审核";
  await textarea.fill(queuedInstruction);

  await expect(page.getByTestId("composer-queue-button")).toBeVisible();
  await expect(page.getByTestId("composer-guidance-button")).toHaveCount(0);
  await expect(page.getByTestId("composer-send-button")).toHaveCount(0);
  await expect(page.getByTestId("composer-stop-button")).toHaveCount(0);

  await textarea.press("Enter");
  await expect(textarea).toHaveValue("");
  await expect(page.getByTestId("plan-review-capsule")).toBeVisible();
  await expect(page.getByTestId("composer-queued-message")).toContainText(queuedInstruction);

  await expect.poll(async () => page.evaluate((expectedText) => {
    const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
    return {
      agentStatus: snapshot?.agentStatus ?? null,
      activeActionRequestKind: snapshot?.activeActionRequestKind ?? null,
      isPlanApproved: snapshot?.isPlanApproved ?? null,
      executionChildTurns: snapshot?.executionChildTurns ?? null,
      queued: snapshot?.workspaceTurnQueueEntries?.map((entry: any) => ({
        status: entry.status,
        text: entry.text,
      })) ?? null,
      expectedText,
    };
  }, queuedInstruction)).toEqual({
    agentStatus: "pending_review",
    activeActionRequestKind: "plan_review",
    isPlanApproved: false,
    executionChildTurns: 0,
    queued: [{ status: "queued", text: queuedInstruction }],
    expectedText: queuedInstruction,
  });
});

const panelModes = ["plan", "diff", "terminal", "closed"] as const;

async function getPanelSnapshot(page: Page) {
  const snapshot = await page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.());
  return {
    showPlanPanel: Boolean(snapshot?.showPlanPanel),
    showDiff: Boolean(snapshot?.showDiff),
    showTerminal: Boolean(snapshot?.showTerminal),
    rightPanelTab: snapshot?.rightPanelTab ?? null,
  };
}

for (const mode of panelModes) {
  test(`Plan review Capsule opens exact approval without changing the panel: ${mode}`, async ({ page }) => {
    await openCapsuleScenario(page, "panel-stability");
    await prepareFormalPlanReview(page);
    await page.evaluate((nextMode) => (window as any).__CODELY_E2E__?.setPanelMode?.(nextMode), mode);

    await expect(page.getByTestId("plan-review-capsule")).toBeVisible();
    await expect(page.getByTestId("plan-review-capsule")).toHaveAttribute("data-action-kind", "plan_review");
    await expect(page.getByTestId("execution-capsule-shell")).toHaveCount(0);
    const before = await getPanelSnapshot(page);
    await page.getByTestId("plan-review-capsule-approve").click();
    await expect(page.getByTestId("plan-approval-dialog")).toBeVisible();
    expect(await getPanelSnapshot(page)).toEqual(before);
    await page.getByTestId("plan-approve-button").click();
    await expect.poll(async () => (
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().isPlanApproved ?? false)
    )).toBe(true);

    expect(await getPanelSnapshot(page)).toEqual(before);
  });

  test(`ExecutionCapsule tool approval preserves right panel state: ${mode}`, async ({ page }) => {
    await openCapsuleScenario(page, "panel-stability");
    await page.evaluate((nextMode) => (window as any).__CODELY_E2E__?.setPanelMode?.(nextMode), mode);
    await page.evaluate(() => (window as any).__CODELY_E2E__?.showToolApprovalPrompt?.());

    await expect(page.getByTestId("execution-capsule-tool-review")).toBeVisible();
    const before = await getPanelSnapshot(page);

    await page.getByTestId("execution-capsule-tool-approve-once").click();
    await expect.poll(async () => (
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().pendingReviewTaskId ?? null)
    )).toBeNull();

    expect(await getPanelSnapshot(page)).toEqual(before);
  });
}

test("Plan review Capsule approves the exact request while the right panel is closed", async ({ page }) => {
  await openCapsuleScenario(page, "panel-stability");
  await prepareFormalPlanReview(page, {
    runId: "run-e2e-plan-review-capsule",
    requestId: "request-e2e-plan-review-capsule",
    reset: false,
  });
  await page.evaluate(() => (window as any).__CODELY_E2E__?.setPanelMode?.("closed"));

  await expect(page.getByTestId("right-panel")).toHaveCount(0);
  await expect(page.getByTestId("plan-review-capsule")).toHaveAttribute(
    "data-request-id",
    "request-e2e-plan-review-capsule",
  );
  await page.getByTestId("plan-review-capsule-approve").click();
  await expect(page.getByTestId("plan-approval-dialog")).toHaveAttribute("data-request-id", "request-e2e-plan-review-capsule");
  await page.getByTestId("plan-approve-button").click();

  await expect.poll(async () => (
    page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().isPlanApproved ?? false)
  )).toBe(true);
  await expect(page.getByTestId("plan-review-capsule")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-tool-review")).toHaveCount(0);
});

test("double-clicking confirmation remains one same-Turn ActionDecision", async ({ page }) => {
  await openCapsuleScenario(page, "panel-stability");
  await prepareFormalPlanReview(page);

  await page.getByTestId("plan-review-capsule-approve").click();
  const approve = page.getByTestId("plan-approve-button");
  await expect(approve).toBeVisible();
  await approve.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

  await expect
    .poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().isPlanApproved ?? false))
    .toBe(true);
  await expect
    .poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().conversationTurns ?? null))
    .toBe(1);
  await expect
    .poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().taskFlowUserCount ?? null))
    .toBe(1);
  await expect
    .poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().currentTurnId ?? ""))
    .toBe("e2e-execution-capsule-panel-stability-turn");
  await expect
    .poll(async () => page.evaluate(() => {
      const entries = JSON.parse(window.localStorage.getItem("main.debugLog.v1") || "[]");
      const queued = entries
        .filter((entry: { source?: string }) => entry.source === "store.plan_approval_same_turn_execution_queued")
        .map((entry: { message?: string }) => JSON.parse(String(entry.message || "{}")));
      return {
        count: queued.length,
        planTurnId: queued[0]?.planTurnId ?? null,
        executionTurnId: queued[0]?.executionTurnId ?? null,
      };
    }))
    .toEqual({
      count: 1,
      planTurnId: "e2e-execution-capsule-panel-stability-turn",
      executionTurnId: "e2e-execution-capsule-panel-stability-turn",
    });
  await expect
    .poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().executionChildTurns ?? null))
    .toBe(0);
  await expect.poll(async () => page.evaluate(() => {
    const entries = JSON.parse(window.localStorage.getItem("main.debugLog.v1") || "[]");
    return entries.filter(
      (entry: { source?: string }) => entry.source === "store.workspace_instruction_admitted",
    ).length;
  })).toBe(0);
});

test("plan approval without a live loop restarts execution on the same conversation turn", async ({ page }) => {
  await openCapsuleScenario(page, "panel-stability");
  await prepareFormalPlanReview(page);
  await page.evaluate(() => (window as any).__CODELY_E2E__?.dropPlanRunOwner?.());

  await page.getByTestId("plan-review-capsule-approve").click();
  await page.getByTestId("plan-approve-button").click();

  await expect
    .poll(async () => page.evaluate(() => {
      const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
      return {
        conversationTurns: snapshot?.conversationTurns ?? null,
        currentTurnId: snapshot?.currentTurnId ?? null,
        startedForTurnId: snapshot?.planApprovalExecutionStartedForTurnId ?? null,
        pendingHandoff: snapshot?.pendingPlanApprovalHandoff ?? null,
      };
    }))
    .toEqual({
      conversationTurns: 1,
      currentTurnId: "e2e-execution-capsule-panel-stability-turn",
      startedForTurnId: "e2e-execution-capsule-panel-stability-turn",
      pendingHandoff: null,
  });
});

test("revoked plan approval cannot be executed by a stale store fallback", async ({ page }) => {
  await openCapsuleScenario(page, "panel-stability");
  await page.evaluate(() => (window as any).__CODELY_E2E__?.resetPlanApprovalPrompt?.());
  await page.evaluate(() => (window as any).__CODELY_E2E__?.dropPlanRunOwner?.());
  await page.evaluate(() => (window as any).__CODELY_E2E__?.approveThenRejectBeforeFallback?.());

  await page.waitForTimeout(100);
  await expect
    .poll(async () => page.evaluate(() => {
      const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
      return {
        isPlanApproved: snapshot?.isPlanApproved ?? null,
        currentTurnStatus: snapshot?.currentTurnStatus ?? null,
        currentTurnResultKind: snapshot?.currentTurnResultKind ?? null,
        startedForTurnId: snapshot?.planApprovalExecutionStartedForTurnId ?? null,
        pendingHandoff: snapshot?.pendingPlanApprovalHandoff ?? null,
      };
    }))
    .toEqual({
      isPlanApproved: false,
      currentTurnStatus: "done",
      currentTurnResultKind: "canceled",
      startedForTurnId: null,
      pendingHandoff: null,
  });
});

test("busy plan resume queues the visible request without replacing the active owner", async ({ page }) => {
  await installTauriSessionPersistenceMock(page);
  await openCapsuleScenario(page, "panel-stability");

  const result = await page.evaluate(() =>
    (window as any).__CODELY_E2E__?.attemptBusyPlanResume?.()
  );

  expect(result).toEqual({
    accepted: false,
    ownerPreserved: true,
    queuedText: "继续",
    startedForTurnId: "e2e-execution-capsule-panel-stability-turn",
  });
});

test("failed same-turn execution submission rolls back the started marker and preserves a retry checkpoint", async ({ page }) => {
  await openCapsuleScenario(page, "panel-stability");
  await prepareFormalPlanReview(page);
  await page.evaluate(() => (window as any).__CODELY_E2E__?.dropPlanRunOwner?.());
  await page.evaluate(() => (window as any).__CODELY_E2E__?.failNextPlanExecutionSubmission?.());

  await page.getByTestId("plan-review-capsule-approve").click();
  await page.getByTestId("plan-approve-button").click();

  await expect
    .poll(async () => page.evaluate(() => {
      const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
      return {
        conversationTurns: snapshot?.conversationTurns ?? null,
        currentTurnStatus: snapshot?.currentTurnStatus ?? null,
        agentStatus: snapshot?.agentStatus ?? null,
        planLifecycleStatus: snapshot?.planLifecycleStatus ?? null,
        startedForTurnId: snapshot?.planApprovalExecutionStartedForTurnId ?? null,
        pendingPlanTurnId: snapshot?.pendingPlanApprovalHandoff?.planTurnId ?? null,
      };
    }))
    .toEqual({
      conversationTurns: 1,
      currentTurnStatus: "paused",
      agentStatus: "idle",
      planLifecycleStatus: "paused",
      startedForTurnId: null,
      pendingPlanTurnId: null,
    });

  await page.getByTestId("plan-resume-button").click();

  await expect
    .poll(async () => page.evaluate(() => {
      const snapshot = (window as any).__CODELY_E2E__?.getSnapshot?.();
      return {
        conversationTurns: snapshot?.conversationTurns ?? null,
        startedForTurnId: snapshot?.planApprovalExecutionStartedForTurnId ?? null,
        pendingPlanTurnId: snapshot?.pendingPlanApprovalHandoff?.planTurnId ?? null,
      };
    }))
    .toEqual({
      conversationTurns: 1,
      startedForTurnId: "e2e-execution-capsule-panel-stability-turn",
      pendingPlanTurnId: null,
    });
});

test("ExecutionCapsule appears for pending review but not pure running progress", async ({ page }) => {
  await openCapsuleScenario(page, "panel-stability");

  await page.evaluate(() => (window as any).__CODELY_E2E__?.setRunState?.("running"));
  await expect(page.getByTestId("execution-capsule-shell")).toHaveCount(0);

  await page.evaluate(() => (window as any).__CODELY_E2E__?.setRunState?.("pending_review"));
  await expect(page.getByTestId("execution-capsule-shell")).toHaveAttribute("data-run-active", "false");

  await page.evaluate(() => (window as any).__CODELY_E2E__?.setRunState?.("idle"));
  await expect.poll(async () => {
    const shell = page.getByTestId("execution-capsule-shell");
    const count = await shell.count();
    if (count === 0) return "gone";
    return await shell.first().getAttribute("data-run-active");
  }).not.toBe("true");
});

test("plan UI accents follow a non-purple theme across appearance modes", async ({ page }) => {
  await openCapsuleScenario(page, "panel-stability");
  await page.evaluate(() => (window as any).__CODELY_E2E__?.setTheme?.("green"));
  await prepareFormalPlanReview(page);

  await expect(page.getByTestId("execution-capsule-shell")).toHaveCount(0);
  await expect(page.getByTestId("plan-review-capsule")).toBeVisible();
  await expect(page.getByTestId("plan-review-capsule-approve")).toBeVisible();
  await expect(page.getByTestId("plan-panel-scroll")).toContainText("ExecutionCapsule 面板稳定设计");

  for (const mode of ["light", "dark", "black"] as const) {
    await page.evaluate((themeMode) => (window as any).__CODELY_E2E__?.setThemeMode?.(themeMode), mode);
    await expect.poll(async () => (
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().themeMode ?? null)
    )).toBe(mode);

    const styles = await page.evaluate(() => {
      const planSurface = document.querySelector<HTMLElement>("[data-testid='plan-review-panel']");
      const primaryIcon = document.querySelector<HTMLElement>("[data-testid='plan-review-capsule'] .plan-decision-title svg");
      const rootStyle = getComputedStyle(document.documentElement);
      return {
        accent: rootStyle?.getPropertyValue("--accent").trim() || "",
        contrast: rootStyle?.getPropertyValue("--accent-contrast").trim() || "",
        surfaceBorder: planSurface ? getComputedStyle(planSurface).borderTopColor : "",
        primaryIconColor: primaryIcon ? getComputedStyle(primaryIcon).color : "",
      };
    });

    expect(styles.accent).toBe("#059669");
    expect(styles.contrast).toBe("#ffffff");
    expect(styles.primaryIconColor).toBe("rgb(5, 150, 105)");
    expect(styles.surfaceBorder).not.toBe("rgb(147, 51, 234)");
  }
});
