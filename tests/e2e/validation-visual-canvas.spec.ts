import { expect, test, type Page } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

const fixtureUrl = "/?e2eScenario=awaiting-choice";

async function seedValidationVisuals(page: Page, theme: "light" | "dark" | "black") {
  await page.goto(fixtureUrl);
  await expect.poll(() => page.evaluate(async () => {
    const url = performance.getEntriesByType("resource")
      .filter((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)?.name;
    if (!url) return false;
    const { useAppStore } = await import(url);
    return useAppStore.getState().harnessRunMarker?.runId === "run-e2e-awaiting-choice";
  })).toBe(true);

  return await page.evaluate(async ({ theme }) => {
    const url = performance.getEntriesByType("resource")
      .filter((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)?.name
      || "/src/store/useAppStore.ts";
    const { useAppStore, buildSessionRuntimeSnapshotFromStoreState } = await import(url);
    const { createPersistedImageThumbnail } = await import("/src/utils/imageUtils.ts");

    const drawMockScreenshot = (variant: "failed" | "passed") => {
      const canvas = document.createElement("canvas");
      canvas.width = 960;
      canvas.height = 540;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#0f172a";
      ctx.fillRect(0, 0, 960, 540);
      // Top navbar
      ctx.fillStyle = "#1e293b";
      ctx.fillRect(0, 0, 960, 58);
      ctx.fillStyle = "#f8fafc";
      ctx.font = "600 18px system-ui, sans-serif";
      ctx.fillText("MAIN Checkout Demo", 28, 36);
      // Status badge inside mock app
      ctx.fillStyle = variant === "failed" ? "#ef4444" : "#10b981";
      ctx.fillRect(770, 16, 158, 28);
      ctx.fillStyle = "#ffffff";
      ctx.font = "600 13px system-ui, sans-serif";
      ctx.fillText(variant === "failed" ? "OVERLAP BUG" : "LAYOUT FIXED", 796, 35);
      // Main card
      ctx.fillStyle = "#1e293b";
      ctx.fillRect(48, 86, 864, 340);
      ctx.fillStyle = "#e2e8f0";
      ctx.font = "600 22px system-ui, sans-serif";
      ctx.fillText("Order Summary", 80, 134);
      ctx.fillStyle = "#94a3b8";
      ctx.font = "15px system-ui, sans-serif";
      ctx.fillText("Subtotal: $128.00  ·  Shipping: Free  ·  Total: $128.00", 80, 174);
      // Footer bar
      ctx.fillStyle = "#334155";
      ctx.fillRect(0, 452, 960, 88);
      ctx.fillStyle = "#cbd5e1";
      ctx.font = "14px system-ui, sans-serif";
      ctx.fillText("© 2026 Demo Store · Terms & Privacy", 48, 502);
      // Checkout button (overlapping footer in failed frame, aligned cleanly in passed frame)
      if (variant === "failed") {
        ctx.fillStyle = "#f97316";
        ctx.fillRect(670, 434, 210, 52);
        ctx.strokeStyle = "#ef4444";
        ctx.lineWidth = 4;
        ctx.strokeRect(666, 430, 218, 60);
        ctx.fillStyle = "#ffffff";
        ctx.font = "600 16px system-ui, sans-serif";
        ctx.fillText("Confirm Order", 718, 466);
      } else {
        ctx.fillStyle = "#10b981";
        ctx.fillRect(670, 346, 210, 48);
        ctx.fillStyle = "#ffffff";
        ctx.font = "600 16px system-ui, sans-serif";
        ctx.fillText("Confirm Order", 718, 376);
      }
      return canvas.toDataURL("image/png");
    };

    const failPng = drawMockScreenshot("failed");
    const passPng = drawMockScreenshot("passed");
    const failThumb = await createPersistedImageThumbnail(failPng, [512, 256, 96]);
    const passThumb = await createPersistedImageThumbnail(passPng, [512, 256, 96]);

    const state = useAppStore.getState();
    const { turnId, runId } = state.harnessRunMarker;
    const config = { ...state.config, workflowMode: "edit", themeMode: theme, language: "zh" };
    const taskFlow = [
      { id: 1, type: "user", turnId, content: "修复结算页 Confirm Order 按钮与页脚重叠的问题，并用浏览器截图验证" },
      { id: 2, type: "tool", turnId, runId, toolCallId: "eval-fail", toolName: "browser_evaluate", target: "http://127.0.0.1:4173/checkout", toolStatus: "failed", status: "error" },
      {
        id: 3,
        type: "system",
        turnId,
        variant: "validation_visual_capture",
        content: "",
        image: {
          id: "browser_evaluate:eval-fail",
          kind: "image",
          label: "Checkout · Demo Store",
          path: ".MAIN/browser-validation/browser-fail-1.png",
          status: "ready",
          previewDataUrl: failPng,
          thumbnailDataUrl: failThumb,
        },
        validationVisual: {
          id: "browser_evaluate:eval-fail",
          source: "browser_evaluate",
          toolName: "browser_evaluate",
          toolCallId: "eval-fail",
          status: "failed",
          title: "Checkout · Demo Store",
          target: "http://127.0.0.1:4173/checkout",
          screenshotPath: ".MAIN/browser-validation/browser-fail-1.png",
          summary: "Confirm Order 按钮与底部页脚存在 18px 纵向重叠",
          facts: [
            { id: "url", label: "页面地址", value: "http://127.0.0.1:4173/checkout" },
            { id: "http_status", label: "HTTP", value: "200", tone: "success" },
            { id: "assertions", label: "断言", value: "2/3", tone: "error" },
            { id: "duration", label: "耗时", value: "840 ms" },
            { id: "screenshot_path", label: "截图路径", value: ".MAIN/browser-validation/browser-fail-1.png" },
          ],
          diagnostics: [
            "button_overlaps_footer: #confirm-order bottom (486px) > footer top (452px)",
          ],
        },
      },
      { id: 4, type: "agent", turnId, visibility: "assistant_update", content: "首次浏览器验证确认 Confirm Order 按钮底部侵入页脚区域，正在调整卡片内边距与按钮位置。" },
      { id: 5, type: "tool", turnId, runId, toolCallId: "eval-pass", toolName: "browser_evaluate", target: "http://127.0.0.1:4173/checkout", toolStatus: "executed", status: "done" },
      {
        id: 6,
        type: "system",
        turnId,
        variant: "validation_visual_capture",
        content: "",
        image: {
          id: "browser_evaluate:eval-pass",
          kind: "image",
          label: "Checkout · Demo Store",
          path: ".MAIN/browser-validation/browser-pass-2.png",
          status: "ready",
          previewDataUrl: passPng,
          thumbnailDataUrl: passThumb,
        },
        validationVisual: {
          id: "browser_evaluate:eval-pass",
          source: "browser_evaluate",
          toolName: "browser_evaluate",
          toolCallId: "eval-pass",
          status: "passed",
          title: "Checkout · Demo Store",
          target: "http://127.0.0.1:4173/checkout",
          screenshotPath: ".MAIN/browser-validation/browser-pass-2.png",
          summary: "HTTP 200 · 3/3 断言通过",
          facts: [
            { id: "url", label: "页面地址", value: "http://127.0.0.1:4173/checkout" },
            { id: "http_status", label: "HTTP", value: "200", tone: "success" },
            { id: "assertions", label: "断言", value: "3/3", tone: "success" },
            { id: "duration", label: "耗时", value: "610 ms" },
            { id: "screenshot_path", label: "截图路径", value: ".MAIN/browser-validation/browser-pass-2.png" },
          ],
        },
      },
      { id: 7, type: "agent", turnId, visibility: "assistant_final", content: "已修复结算卡片的底部留白与定位，二次浏览器验证全部 3 项布局断言通过，按钮与页脚完全分离。" },
    ];
    const conversationTurns = state.conversationTurns.map((turn: any) => ({
      ...turn,
      mode: "edit",
      displayIntent: "execute",
      status: "done",
      collapsed: true,
      processCollapsed: true,
      blockIds: taskFlow.map((block) => block.id),
      runtimeOutcome: { status: "completed", resultKind: "success", runId },
    }));
    const current = {
      ...state,
      config,
      taskFlow,
      conversationTurns,
      activeActionRequest: null,
      pendingToolCall: null,
      runtimeV2Checkpoints: {},
      isGenerating: false,
      agentStatus: "idle",
      harnessRunMarker: { ...state.harnessRunMarker, status: "completed" },
    };
    const snapshot = buildSessionRuntimeSnapshotFromStoreState(current);
    if (JSON.stringify(snapshot).includes(failPng) || JSON.stringify(snapshot).includes(passPng)) {
      throw new Error("Full validation PNG leaked into persisted session snapshot");
    }
    useAppStore.setState(current);
    return { failPng, passPng };
  }, { theme });
}

for (const theme of ["dark", "light", "black"] as const) {
  test(`Validation screenshots stay inline until manually opened in Canvas (${theme})`, async ({ page }, testInfo) => {
    await installCapsuleFixtureStartup(page);
    await seedValidationVisuals(page, theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    // 1. Default state: Canvas panel MUST NOT auto-open
    await expect(page.getByTestId("canvas-workspace")).toHaveCount(0);
    const card = page.getByTestId("validation-visual-capture");
    await expect(card).toHaveCount(1);
    await expect(card.getByTestId("validation-visual-filmstrip-item")).toHaveCount(2);
    await expect(card).toHaveAttribute("data-visual-status", "passed");

    if (theme === "dark" || theme === "light") {
      await page.screenshot({
        path: testInfo.outputPath(`chat-inline-filmstrip-${theme}.png`),
        animations: "disabled",
      });
    }

    // 2. Switching frames inline in filmstrip does NOT auto-open Canvas
    await card.getByTestId("validation-visual-filmstrip-item").first().click();
    await expect(card).toHaveAttribute("data-visual-status", "failed");
    await expect(page.getByTestId("canvas-workspace")).toHaveCount(0);

    // Switch back to latest frame, then manually click "Compare in Canvas (2)"
    await card.getByTestId("validation-visual-filmstrip-item").nth(1).click();
    const openCanvasBtn = card.getByTestId("open-validation-visual-canvas");
    await openCanvasBtn.click();

    // 3. Right-side Canvas validation visual inspector opens on explicit click
    await expect(page.getByTestId("canvas-workspace")).toBeVisible();
    await expect(page.getByTestId("canvas-validation-visual-view")).toBeVisible();
    await expect(page.getByTestId("canvas-vv-receipt-panel")).toBeVisible();
    await expect(page.getByTestId("canvas-vv-observation-panel")).toBeVisible();
    await expect(page.getByTestId("canvas-vv-stage-image")).toBeVisible();

    if (theme === "dark" || theme === "light") {
      await page.screenshot({ path: testInfo.outputPath(`canvas-inspector-single-${theme}.png`) });
    }

    // 4. Switch to Side-by-Side Compare mode in Canvas
    await page.getByTestId("canvas-vv-mode-compare").click();
    await expect(page.getByTestId("canvas-vv-compare-grid")).toBeVisible();

    if (theme === "dark") {
      await page.screenshot({ path: testInfo.outputPath(`canvas-inspector-compare-${theme}.png`) });
    }

    // 5. Quote back to Composer: opt-in checkbox defaults to unchecked (context-safe!)
    await page.getByTestId("canvas-vv-mode-single").click();
    const attachCheckbox = page.getByTestId("canvas-vv-attach-image-toggle").locator("input[type=checkbox]");
    await expect(attachCheckbox).not.toBeChecked();
    await page.getByTestId("quote-canvas-answer").click();
    const composerTextarea = page.locator("textarea").first();
    await expect(composerTextarea).toContainText("Checkout · Demo Store");
    await expect(page.locator("img[alt='pasted-0']")).toHaveCount(0);

    // Explicitly opting in attaches ONLY the single selected screenshot to Composer draft
    await attachCheckbox.check();
    await expect(attachCheckbox).toBeChecked();
    await page.getByTestId("quote-canvas-answer").click();
    await expect(page.locator("img[alt='pasted-0']")).toHaveCount(1);
  });
}
