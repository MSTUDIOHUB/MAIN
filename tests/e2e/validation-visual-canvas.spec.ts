import { expect, test, type Page } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

const fixtureUrl = "/?e2eScenario=awaiting-choice";

async function seedValidationVisuals(page: Page, theme: "light" | "dark" | "black", language: "zh" | "en" = "zh",
  scenario: "pair" | "single" | "running" | "many" | "repeat" | "commands" = "pair", observation?: string) {
  await page.goto(fixtureUrl);
  await expect.poll(() => page.evaluate(async () => {
    const url = performance.getEntriesByType("resource")
      .filter((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)?.name;
    if (!url) return false;
    const { useAppStore } = await import(url);
    return useAppStore.getState().harnessRunMarker?.runId === "run-e2e-awaiting-choice";
  })).toBe(true);

  return await page.evaluate(async ({ theme, language, scenario, observation }) => {
    const url = performance.getEntriesByType("resource")
      .filter((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)?.name
      || "/src/store/useAppStore.ts";
    const { useAppStore, buildSessionRuntimeSnapshotFromStoreState } = await import(url);
    const { createPersistedImageThumbnail } = await import("/src/utils/imageUtils.ts");

    const drawMockScreenshot = (variant: "failed" | "passed", label = "MAIN Checkout Demo") => {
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
      ctx.fillText(label, 28, 36);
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
    const running = scenario === "running";
    const config = { ...state.config, workflowMode: "edit", themeMode: theme, language, ...(running && { chatFontSize: 20 }) };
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
      { id: 4, type: "agent", turnId, visibility: "assistant_update", content: observation ?? "首次浏览器验证确认 Confirm Order 按钮底部侵入页脚区域，正在调整卡片内边距与按钮位置。" },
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
    if (scenario === "commands") {
      const { buildValidationVisualEvidence, validationImageDigest } = await import("/src/lib/validationVisual.ts");
      const command = "node render.mjs --input fixtures/checkout/full-cart.json --viewport 960x540 " +
        "--capture checkout --details checkout-summary --theme dark --output artifacts/before.png --detail-output artifacts/detail.png";
      const tool = (id: number, toolCallId: string) => ({
        ...taskFlow[4], id, toolCallId, toolName: "run_command", target: command,
      });
      const shot = async (id: number, toolCallId: string, name: string, previewDataUrl: string) => {
        const path = "artifacts/" + name;
        const validationVisual = buildValidationVisualEvidence({ toolName: "run_command", toolCallId,
          args: { command }, output: { exitCode: 0, fileSizeBytes: 1440 }, screenshotPath: path,
          imageDigest: validationImageDigest(previewDataUrl), language });
        return { ...taskFlow[5], id, validationVisual, image: {
          ...taskFlow[5].image!, id: validationVisual.id, path, label: name, previewDataUrl,
          thumbnailDataUrl: await createPersistedImageThumbnail(previewDataUrl, [256]),
        } };
      };
      taskFlow.splice(1, 5, tool(2, "cmd-a"),
        await shot(3, "cmd-a", "before.png", failPng),
        await shot(8, "cmd-a", "detail.png", drawMockScreenshot("failed", "Detail")),
        taskFlow[3], tool(5, "cmd-b"),
        await shot(6, "cmd-b", "before.png", passPng));
    } else if (scenario === "repeat") {
      const { validationImageDigest } = await import("/src/lib/validationVisual.ts");
      taskFlow.splice(1, 3);
      const template = taskFlow.find(block => block.id === 6)!;
      const id = "browser_evaluate:eval-repeat";
      Object.assign(template.validationVisual!, { imageDigest: validationImageDigest(passPng) });
      taskFlow.splice(-1, 0, { ...taskFlow[1], id: 8, toolCallId: "eval-repeat" },
        { ...template, id: 9, image: { ...template.image!, id },
          validationVisual: { ...template.validationVisual!, id, toolCallId: "eval-repeat" } });
    } else if (scenario === "many") {
      const template = taskFlow.find(block => block.id === 6)!;
      for (let n = 3; n <= 6; n++) {
        const id = `browser_evaluate:eval-${n}`;
        const path = `.MAIN/browser-validation/checkout-${n}.png`;
        const previewDataUrl = drawMockScreenshot("passed", `Checkout ${n}`);
        taskFlow.splice(-1, 0, {
          ...template, id: n + 5,
          image: { ...template.image!, id, path, previewDataUrl, thumbnailDataUrl: await createPersistedImageThumbnail(previewDataUrl, [256]) },
          validationVisual: {
            ...template.validationVisual!, id, toolCallId: `eval-${n}`, screenshotPath: path,
            facts: template.validationVisual!.facts.map(fact => fact.id === "screenshot_path" ? { ...fact, value: path } : fact),
          },
        });
      }
    } else if (running) {
      taskFlow.pop(); // No final reply yet.
      const check = taskFlow.find(block => block.id === 3)!.validationVisual!;
      check.target += "/" + "name-without-spaces".repeat(12);
      check.facts.find(fact => fact.id === "url")!.value = check.target;
    } else if (scenario === "single") {
      taskFlow.splice(1, 3);
      const receipt = taskFlow.find(block => block.id === 6)!.validationVisual!;
      receipt.summary += " · 5 项控制台错误";
      receipt.facts.splice(3, 0, { id: "runtime_errors", label: "控制台/页面错误", value: "5", tone: "error" });
    }
    const conversationTurns = state.conversationTurns.map((turn: any) => ({
      ...turn,
      mode: "edit",
      displayIntent: "execute",
      status: running ? "running" : "done",
      collapsed: true,
      processCollapsed: true,
      blockIds: taskFlow.map((block) => block.id),
      runtimeOutcome: running ? undefined : { status: "completed", resultKind: "success", runId },
    }));
    const current = {
      ...state,
      config,
      taskFlow,
      conversationTurns,
      activeActionRequest: null,
      pendingToolCall: null,
      runtimeV2Checkpoints: {},
      isGenerating: running,
      agentStatus: running ? "running" : "idle",
      harnessRunMarker: { ...state.harnessRunMarker, status: running ? "running" : "completed" },
    };
    const snapshot = buildSessionRuntimeSnapshotFromStoreState(current);
    if (scenario === "repeat") {
      const saved = snapshot.taskFlow.filter((item: any) => item.validationVisual);
      const digest = saved[0]?.validationVisual?.imageDigest;
      if (saved.length !== 2 || !digest || saved.some((item: any) => item.validationVisual.imageDigest !== digest ||
        !item.image.thumbnailDataUrl || item.image.previewDataUrl)) throw new Error("Missing or invalid saved screenshot evidence");
      current.taskFlow = snapshot.taskFlow;
    }
    if (JSON.stringify(snapshot).includes(failPng) || JSON.stringify(snapshot).includes(passPng)) {
      throw new Error("Full validation PNG leaked into persisted session snapshot");
    }
    useAppStore.setState(current);
    return { failPng, passPng, storeUrl: url };
  }, { theme, language, scenario, observation });
}

test("Canvas renders observation Markdown per frame and preserves the original quote", async ({ page }, info) => {
  const observation = [
    "### 从截图观察到的现象",
    "- **按钮**与页脚重叠了 `18px`。",
    "- **标题**显示正常，金额和数量都可见。",
    "",
    "**建议** 调整 `#confirm-order` 的底部留白。",
    "",
    "| 检查项 | 结果 |", "| --- | --- |", "| 标题 | 通过 |",
    "",
    "```css", "#confirm-order { margin-bottom: 24px; }", "```",
    "",
    "![布局示意图](/observation-example.png)",
  ].join("\n");
  await installCapsuleFixtureStartup(page);
  await seedValidationVisuals(page, "light", "zh", "pair", observation);
  await page.getByTestId("open-validation-visual-canvas").click();
  const panel = page.getByTestId("canvas-vv-observation-panel");
  await expect(panel).toContainText("已修复结算卡片");
  await page.getByTestId("canvas-vv-frame-tab").first().click();
  await expect(panel).toContainText("从截图观察到的现象");
  await panel.screenshot({ path: info.outputPath("observation.png"), animations: "disabled" });
  await expect(panel.locator("[data-markdown-heading-level='3']")).toHaveText("从截图观察到的现象");
  await expect(panel.getByRole("listitem")).toHaveCount(2);
  await expect(panel.locator("li strong")).toHaveText(["按钮", "标题"]);
  await expect(panel.locator("li code")).toHaveText("18px");
  await expect(panel.getByRole("cell", { name: "通过" })).toBeVisible();
  await expect(panel.locator("pre code")).toContainText("margin-bottom: 24px");
  await expect(panel.locator("img, iframe")).toHaveCount(0);
  await expect(panel).toContainText("布局示意图");
  await expect(panel).not.toContainText("**按钮**");
  expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(page.getByTestId("canvas-vv-receipt-panel").locator(".markdown-body")).toHaveCount(0);
  await page.getByTestId("quote-canvas-answer").click();
  expect(await page.getByTestId("composer-textarea").inputValue()).toContain(observation);
  await page.getByTestId("canvas-vv-frame-tab").last().click();
  await expect(panel).toContainText("已修复结算卡片");
  await expect(panel.locator("li")).toHaveCount(0);
});

test("command cards keep local previews and open the entire turn at the chosen frame", async ({ page }, info) => {
  await installCapsuleFixtureStartup(page);
  await seedValidationVisuals(page, "dark", "zh", "commands");
  const t = (id: string) => page.getByTestId(id);
  const cards = t("validation-visual-capture");
  await expect(cards).toHaveCount(2);
  const first = cards.first();
  const second = cards.last();
  await expect(first.getByTestId("validation-visual-filmstrip-item")).toHaveCount(2);
  await expect(first).toContainText("2 / 2");
  await expect(second.getByTestId("validation-visual-filmstrip-item")).toHaveCount(0);
  await expect(second.locator(".validation-visual-title")).toHaveText("before.png");
  await expect(first.locator(".validation-visual-target")).toContainText("node render.mjs");
  await expect(first.locator(".validation-visual-summary")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("command-cards.png"), animations: "disabled" });

  await first.getByTestId("validation-visual-filmstrip-item").first().click();
  await first.getByTestId("open-validation-visual-canvas").click();
  const tabs = t("canvas-vv-frame-tab");
  await expect(tabs).toHaveCount(3);
  await expect(tabs.first()).toHaveAttribute("aria-pressed", "true");
  await expect(first).toHaveAttribute("data-active", "true");
  await expect(second).not.toHaveAttribute("data-active", "true");
  await t("canvas-vv-annotate").click();
  await page.keyboard.press("ArrowRight");
  await t("canvas-vv-annotation").fill("第一张截图的批注");
  await t("return-to-conversation").click();
  await expect(first.getByTestId("open-validation-visual-canvas")).toBeFocused();

  const compare = second.getByTestId("compare-validation-visual-canvas");
  await compare.click();
  const left = t("canvas-vv-compare-left").getByRole("combobox");
  await expect(left).toHaveValue("1");
  await expect(t("canvas-vv-compare-right").getByRole("combobox")).toHaveValue("2");
  await left.selectOption("0");
  await expect(t("canvas-vv-compare-left").getByRole("textbox")).toHaveValue("第一张截图的批注");
  await t("return-to-conversation").click();
  await expect(compare).toBeFocused();
  await expect(first).toContainText("1 / 2");
  await t("turn-outputs").getByText("查看预览与快照").click();
  await t("turn-outputs").getByRole("button", { name: /验证截图.*3/ }).click();
  await expect(tabs).toHaveCount(3);
  await expect(tabs.last()).toHaveAttribute("aria-pressed", "true");
});

test("a repeated command frame moves to its latest card without losing the ongoing review", async ({ page }) => {
  await installCapsuleFixtureStartup(page);
  const { storeUrl } = await seedValidationVisuals(page, "light", "zh", "commands");
  const t = (id: string) => page.getByTestId(id);
  const cards = t("validation-visual-capture");
  await cards.first().getByTestId("open-validation-visual-canvas").click();
  await t("canvas-vv-annotate").click();
  await page.keyboard.press("ArrowRight");
  const note = t("canvas-vv-annotation");
  await note.fill("保留这次选区");
  await page.evaluate(async url => {
    const { useAppStore } = await import(url);
    const state = useAppStore.getState();
    const prior = state.taskFlow.find((block: any) => block.id === 8);
    const id = "command_screenshot:cmd-c:artifacts/detail.png";
    const command = { ...state.taskFlow.find((block: any) => block.id === 5), id: 9, toolCallId: "cmd-c" };
    const repeated = { ...prior, id: 10, image: { ...prior.image, id },
      validationVisual: { ...prior.validationVisual, id, toolCallId: "cmd-c" } };
    const taskFlow = [...state.taskFlow.slice(0, -1), command, repeated, state.taskFlow.at(-1)];
    useAppStore.setState({ taskFlow, conversationTurns: state.conversationTurns.map((turn: any) => ({
      ...turn, collapsed: false, processCollapsed: false, blockIds: taskFlow.map(block => block.id),
    })) });
  }, storeUrl);
  await expect(cards).toHaveCount(3);
  await expect(t("validation-visual-filmstrip-item")).toHaveCount(0);
  await expect(cards.last()).toContainText(/相同画面\s*2 次/);
  await expect(cards.last()).toHaveAttribute("data-active", "true");
  await expect(t("canvas-vv-frame-tab")).toHaveCount(3);
  await expect(t("canvas-vv-frame-tab").last()).toHaveAttribute("aria-pressed", "true");
  await expect(t("canvas-vv-receipt-panel")).toContainText(/相同画面\s*2 次/);
  await expect(note).toHaveValue("保留这次选区");
  await t("return-to-conversation").click();
  await expect(cards.last().getByTestId("open-validation-visual-canvas")).toBeFocused();
});

test("restored turns keep identical captures, command IDs and Canvas selection separate", async ({ page }) => {
  await installCapsuleFixtureStartup(page);
  const { storeUrl } = await seedValidationVisuals(page, "black", "zh", "commands");
  await page.evaluate(async url => {
    const { useAppStore, buildSessionRuntimeSnapshotFromStoreState } = await import(url);
    const saved = buildSessionRuntimeSnapshotFromStoreState(useAppStore.getState());
    const turnId = "next-command-turn";
    // Replay only the first command in another turn, including the same frame IDs.
    const next = saved.taskFlow.slice(0, 4).map((block: any) => ({ ...block, turnId, id: block.id + 100 }));
    const turn = saved.conversationTurns[0];
    useAppStore.setState({
      taskFlow: [...saved.taskFlow, ...next],
      conversationTurns: [
        { ...turn, runtimeOutcome: { ...turn.runtimeOutcome, resultKind: "canceled" } },
        { ...turn, id: turnId, blockIds: next.map((block: any) => block.id) },
      ],
    });
  }, storeUrl);
  const cards = page.getByTestId("validation-visual-capture");
  await expect(cards).toHaveCount(3);
  await expect(cards.getByTestId("validation-visual-filmstrip-item")).toHaveCount(4);
  await expect(cards.first()).not.toContainText("相同画面");
  await expect(cards.last()).not.toContainText("相同画面");
  for (const [card, count] of [[cards.last(), 2], [cards.first(), 3]] as const) {
    const open = card.getByTestId("open-validation-visual-canvas");
    await open.click();
    const tabs = page.getByTestId("canvas-vv-frame-tab");
    await expect(tabs).toHaveCount(count);
    await expect(tabs.nth(1)).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".validation-visual-card[data-active]")).toHaveCount(1);
    await expect(card).toHaveAttribute("data-active", "true");
    await page.getByTestId("return-to-conversation").click();
    await expect(open).toBeFocused();
  }
});

test("identical captures share a single preview and Canvas frame with an occurrence count", async ({ page }, info) => {
  await installCapsuleFixtureStartup(page);
  const { storeUrl } = await seedValidationVisuals(page, "light", "zh", "repeat");
  const card = page.getByTestId("validation-visual-capture");
  await expect(card).toHaveCount(1);
  await expect(card).toContainText(/相同画面\s*2 次/);
  await expect(card.getByTestId("validation-visual-filmstrip-item")).toHaveCount(0);
  await expect(card.getByTestId("compare-validation-visual-canvas")).toHaveCount(0);
  await card.screenshot({ path: info.outputPath("same-frame.png"), animations: "disabled" });
  await card.getByTestId("open-validation-visual-canvas").click();
  await expect(page.getByTestId("canvas-validation-visual-view")).toBeVisible();
  await expect(page.getByTestId("canvas-validation-visual-view")).toContainText(/相同画面\s*2 次/);
  await page.getByTestId("canvas-vv-annotate").click();
  await page.keyboard.press("ArrowRight");
  const note = page.getByTestId("canvas-vv-annotation");
  await note.fill("保留这条批注");
  await page.evaluate(async url => {
    const { useAppStore } = await import(url);
    const state = useAppStore.getState();
    const prior = state.taskFlow.find((item: any) => item.id === 9);
    const extra = { ...prior, id: 10, validationVisual: { ...prior.validationVisual, id: "eval-last", toolCallId: "last" } };
    useAppStore.setState({ taskFlow: [...state.taskFlow, extra], conversationTurns: state.conversationTurns.map((turn: any) =>
      turn.id === prior.turnId ? { ...turn, blockIds: [...turn.blockIds, 10] } : turn) });
  }, storeUrl);
  await expect(page.getByTestId("canvas-validation-visual-view")).toContainText(/相同画面\s*3 次/);
  await expect(note).toHaveValue("保留这条批注");
});

test("a single browser check stays centered and surfaces console errors alongside a pass", async ({ page }, info) => {
  await page.setViewportSize({ width: 1570, height: 950 });
  await installCapsuleFixtureStartup(page);
  await seedValidationVisuals(page, "light", "zh", "single");
  const card = page.getByTestId("validation-visual-capture");
  await expect(card).toBeVisible();
  await card.screenshot({ path: info.outputPath("browser-check.png"), animations: "disabled" });
  const body = page.locator(".main-conversation-body");
  const outer = (await body.boundingBox())!;
  const box = (await card.boundingBox())!;
  expect(outer.width).toBeGreaterThan(720);
  expect(Math.abs(box.x + box.width / 2 - outer.x - outer.width / 2)).toBeLessThan(1);
  await expect(card).toHaveAttribute("data-visual-status", "passed");
  await expect(card.getByText("验证通过")).toBeVisible();
  await expect(card.getByText("控制台/页面错误")).toBeVisible();
  expect((await card.innerText()).match(/3\/3/g)).toHaveLength(1);
  await expect(card.getByTestId("validation-visual-filmstrip-item")).toHaveCount(0);
  const preview = card.getByRole("button", { name: "预览 Checkout · Demo Store" });
  await preview.click();
  await expect(page.getByTestId("user-image-preview")).toBeVisible();
  await page.keyboard.press("Escape");
  const action = card.getByTestId("open-validation-visual-canvas");
  await expect(action).toHaveAccessibleName("查看与批注");
  await expect(card.getByTestId("compare-validation-visual-canvas")).toHaveCount(0);
  await action.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("canvas-validation-visual-view")).toBeVisible();
  await expect(card).toHaveAttribute("data-active", "true");
  await page.getByTestId("return-to-conversation").click();
  await expect(action).toBeFocused();
});

test("Screenshot annotations stay local until quoted and follow the image under zoom", async ({ page }) => {
  await installCapsuleFixtureStartup(page);
  await seedValidationVisuals(page, "dark");
  const t = (id: string) => page.getByTestId(id);
  await t("open-validation-visual-canvas").click();
  await t("canvas-vv-annotate").click();
  const image = t("canvas-vv-stage-image");
  const bounds = (await image.boundingBox())!;
  // Drag backwards to enclose the button. Coordinates should refer to the image, not the viewport.
  await page.mouse.move(bounds.x + bounds.width * .95, bounds.y + bounds.height * .8);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width * .65, bounds.y + bounds.height * .6, { steps: 5 });
  await page.mouse.up();
  const annotation = t("canvas-vv-annotation");
  await annotation.fill("请加大按钮右侧留白");
  const composer = t("composer-textarea");
  await expect(composer).toHaveValue("");
  await expect(t("canvas-vv-attach-image-toggle").locator("input")).not.toBeChecked();
  await page.getByTitle("放大", { exact: true }).click();
  const enlarged = (await image.boundingBox())!;
  const region = (await t("canvas-vv-region").boundingBox())!;
  expect(enlarged.width).toBeGreaterThan(bounds.width);
  expect((region.x - enlarged.x) / enlarged.width).toBeCloseTo(.65, 2);
  expect((region.y - enlarged.y) / enlarged.height).toBeCloseTo(.6, 2);
  expect(region.width / enlarged.width).toBeCloseTo(.3, 2);
  expect(region.height / enlarged.height).toBeCloseTo(.2, 2);

  await t("quote-canvas-answer").click();
  await expect(composer).toHaveValue(/browser-pass-2\.png[\s\S]*用户批注 · 截图 #2[\s\S]*x=65%, y=60%[\s\S]*请加大按钮右侧留白/);
  await expect(page.locator("img[alt='pasted-0']")).toHaveCount(0);
  const attach = t("canvas-vv-attach-image-toggle").locator("input");
  await attach.check();
  await annotation.fill("不带到其他截图");
  await t("canvas-vv-frame-tab").first().click();
  await expect(t("canvas-vv-region")).toHaveCount(0);
  await expect(annotation).toHaveCount(0);
  await expect(attach).not.toBeChecked();
  await expect(composer).toHaveValue(/请加大按钮右侧留白/);
  await composer.fill("");
  await t("quote-canvas-answer").click();
  await expect(composer).toHaveValue(/browser-fail-1\.png/);
  await expect(composer).not.toHaveValue(/用户批注|不带到其他截图/);
  await t("validation-visual-filmstrip-item").last().click();
  await t("open-validation-visual-canvas").click();
  await expect(annotation).toHaveValue("不带到其他截图");
  await expect(t("canvas-vv-region")).toHaveCount(1);
});

async function mockScreenshotAssets(page: Page) {
  await page.evaluate(() => {
    const bridge = (window as any).__TAURI_INTERNALS__;
    const invoke = bridge.invoke;
    bridge.invoke = async (command: string, args: any) => {
      if (command === "list_canvas_boards" || command === "load_canvas_board") {
        const saved = JSON.parse(sessionStorage.getItem("saved-board") ?? "null");
        if (command === "list_canvas_boards") return saved ? [saved.meta] : [];
        return saved?.meta.id === args.boardId ? { ...saved.meta, board: saved.board, revision: saved.revision } : null;
      }
      if (command === "save_canvas_board") {
        const revision = args.expectedRevision + 1;
        sessionStorage.setItem("saved-board", JSON.stringify({ meta: args.meta, board: args.board, revision }));
        return revision;
      }
      if (command === "ingest_canvas_asset_bytes") {
        sessionStorage.setItem("asset-imports", String(Number(sessionStorage.getItem("asset-imports")) + 1));
        const { fileName, mime, bytes } = args;
        const meta = { assetId: fileName, fileName, mime, assetKind: "image", sizeBytes: bytes.length };
        const dataUrl = `data:${mime};base64,` + btoa(bytes.map((byte: number) => String.fromCharCode(byte)).join(""));
        sessionStorage.setItem("asset:" + fileName, JSON.stringify({ ...meta, dataUrl }));
        return meta;
      }
      if (command === "read_canvas_asset_content") return JSON.parse(sessionStorage.getItem("asset:" + args.assetId) ?? "null");
      return invoke(command, args);
    };
  });
}

test("screenshot actions always open the chosen review, even after editing its saved draft", async ({ page }, info) => {
  await installCapsuleFixtureStartup(page);
  await seedValidationVisuals(page, "light", "zh", "many");
  await mockScreenshotAssets(page);
  const t = (id: string) => page.getByTestId(id);
  const open = t("open-validation-visual-canvas");
  const compare = t("compare-validation-visual-canvas");
  const back = t("return-to-conversation");
  const left = t("canvas-vv-compare-left");
  const right = t("canvas-vv-compare-right");
  const imports = () => page.evaluate(() => Number(sessionStorage.getItem("asset-imports")));

  await t("validation-visual-filmstrip-item").nth(3).click();
  await expect(compare).toHaveAccessibleName(/并排对比/);
  await compare.click();
  await expect(left.getByRole("combobox")).toHaveValue("2");
  await expect(right.getByRole("combobox")).toHaveValue("3");
  await left.getByTitle("放大", { exact: true }).click();
  await expect(left.getByTitle("适应画幅 / 100%")).toHaveText("125%");
  await expect(right.getByRole("combobox")).toHaveValue("3");
  await left.getByRole("combobox").selectOption("1");
  await right.getByTestId("canvas-vv-annotate").click();
  await page.keyboard.press("ArrowDown");
  await right.getByRole("textbox").fill("只在第四张截图上修改");
  await right.getByTitle("放大", { exact: true }).click();
  const focus = t("canvas-answer-view").getByTestId("canvas-focus-toggle");
  await focus.click();
  await expect(focus).toHaveAttribute("aria-pressed", "true");
  await expect(right.getByRole("textbox")).toHaveValue("只在第四张截图上修改");
  await focus.click();
  await expect(left.getByRole("combobox")).toHaveValue("1");
  await expect(right.getByRole("combobox")).toHaveValue("3");
  expect(await imports()).toBe(0);
  expect(await page.evaluate(() => sessionStorage.getItem("saved-board"))).toBeNull();

  await expect(t("open-full-canvas")).toHaveText("创建画布草稿");
  await t("open-full-canvas").click();
  const firstNote = t("canvas-note-card").first();
  await firstNote.locator(".canvas-card-heading h3").dblclick();
  const title = firstNote.getByTestId("canvas-note-title-input");
  await title.fill("保留已修改的标题");
  await title.press("Enter");
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("saved-board"))).toContain("保留已修改的标题");
  expect(await page.evaluate(() => sessionStorage.getItem("saved-board"))).not.toContain("只在第四张截图上修改");
  expect(await imports()).toBe(6);
  await t("canvas-reopen-preview").click();
  await expect(left.getByRole("combobox")).toHaveValue("1");
  await expect(right.getByRole("combobox")).toHaveValue("3");
  await expect(right.getByRole("textbox")).toHaveValue("只在第四张截图上修改");
  await expect(right.getByTitle("适应画幅 / 100%")).toHaveText("125%");
  await back.click();
  await expect(compare).toBeFocused();

  await t("validation-visual-filmstrip-item").nth(3).click();
  await open.click();
  await expect(t("canvas-vv-mode-single")).toHaveAttribute("aria-pressed", "true");
  await expect(t("canvas-vv-frame-tab").nth(3)).toHaveAttribute("aria-pressed", "true");
  await expect(t("canvas-vv-frame-tab").nth(3)).toBeInViewport({ ratio: .98 });
  await expect(t("canvas-vv-annotation")).toHaveValue("只在第四张截图上修改");
  await t("canvas-vv-annotation").press("Escape");
  await expect(t("canvas-vv-region")).toHaveCount(1);
  await t("canvas-answer-view").screenshot({ path: info.outputPath("review-with-existing-draft.png") });
  await back.press("Escape");
  await expect(open).toBeFocused();
  await expect(t("canvas-workspace")).toHaveCount(0);

  await compare.click();
  await expect(left.getByRole("combobox")).toHaveValue("1");
  await expect(right.getByRole("combobox")).toHaveValue("3");
  await expect(right.getByTestId("canvas-vv-annotation-select")).toContainText("只在第四张截图上修改");
  await expect(t("open-full-canvas")).toHaveText("画布草稿");
  await t("open-full-canvas").click();
  await expect(firstNote.locator(".canvas-card-heading h3")).toHaveText("保留已修改的标题");
  await expect(t("canvas-note-card")).toHaveCount(6);
  expect(await imports()).toBe(6);
  await back.click();
  await expect(compare).toBeFocused();
  await expect(t("composer-textarea")).toHaveValue("");

  // A fresh window restores the saved board, but not private in-memory regions.
  await seedValidationVisuals(page, "light", "zh", "many");
  await mockScreenshotAssets(page);
  await open.click();
  await expect(t("canvas-vv-stage-image")).toBeVisible();
  await expect(t("canvas-vv-note-count")).toHaveCount(0);
  await expect(t("open-full-canvas")).toHaveText("画布草稿");
  await t("open-full-canvas").click();
  await expect(firstNote.locator(".canvas-card-heading h3")).toHaveText("保留已修改的标题");
  expect(await imports()).toBe(6);
});

test("a live capture appends a frame without interrupting review or sharing private regions", async ({ page }) => {
  await installCapsuleFixtureStartup(page);
  const { storeUrl } = await seedValidationVisuals(page, "light", "zh", "running");
  const t = (id: string) => page.getByTestId(id);
  const open = t("open-validation-visual-canvas");
  const tabs = t("canvas-vv-frame-tab");
  await t("validation-visual-filmstrip-item").first().click();
  await open.click();
  await expect(tabs.first()).toHaveAttribute("aria-pressed", "true");
  await expect(t("canvas-answer-view").getByTestId("canvas-focus-toggle")).toBeDisabled();
  await t("canvas-vv-annotate").click();
  await page.keyboard.press("ArrowRight");
  const note = t("canvas-vv-annotation");
  await note.fill("待确认的区域");
  const leaked = await page.evaluate(async storeUrl => {
    const { useAppStore, buildSessionRuntimeSnapshotFromStoreState } = await import(storeUrl);
    const state = useAppStore.getState();
    const previous = state.taskFlow.find((block: any) => block.id === 6);
    const id = "browser_evaluate:eval-extra";
    const path = ".MAIN/browser-validation/extra.png";
    const extra = {
      ...previous, id: 7, image: { ...previous.image, id, path },
      validationVisual: { ...previous.validationVisual, id, toolCallId: "eval-extra", screenshotPath: path },
    };
    useAppStore.setState({
      taskFlow: [...state.taskFlow, extra],
      conversationTurns: state.conversationTurns.map((turn: any) =>
        turn.id === previous.turnId ? { ...turn, blockIds: [...turn.blockIds, extra.id] } : turn),
    });
    const snapshot = buildSessionRuntimeSnapshotFromStoreState(useAppStore.getState());
    return JSON.stringify([snapshot, localStorage, sessionStorage]).includes("待确认的区域");
  }, storeUrl);
  expect(leaked).toBe(false);
  await expect(tabs).toHaveCount(3);
  await expect(tabs.first()).toHaveAttribute("aria-pressed", "true");
  await expect(note).toBeFocused();
  await expect(note).toHaveValue("待确认的区域");
  await tabs.last().click();
  await expect(t("canvas-vv-region")).toHaveCount(0);
  await t("return-to-conversation").click();
  await expect(open).toBeFocused();
  await t("validation-visual-filmstrip-item").first().click();
  await open.click();
  await expect(note).toHaveValue("待确认的区域");
  await expect(t("composer-textarea")).toHaveValue("");
});

test("the same frame IDs cannot expose annotations in another turn or session", async ({ page }) => {
  await installCapsuleFixtureStartup(page);
  const { storeUrl } = await seedValidationVisuals(page, "dark");
  const t = (id: string) => page.getByTestId(id);
  await t("open-validation-visual-canvas").click();
  await t("canvas-vv-annotate").click();
  await page.keyboard.press("ArrowLeft");
  await t("canvas-vv-annotation").fill("批注只属于原回合");
  await t("return-to-conversation").click();
  for (const destination of ["another-turn", "another-session"]) {
    await page.evaluate(async ({ storeUrl, destination }) => {
      const { useAppStore } = await import(storeUrl);
      const state = useAppStore.getState();
      const turnId = destination === "another-turn" ? "new-turn" : state.harnessRunMarker.turnId;
      useAppStore.setState({
        currentSessionId: destination === "another-session" ? Number(state.currentSessionId) + 1 : state.currentSessionId,
        taskFlow: state.taskFlow.map((block: any) => ({ ...block, turnId })),
        conversationTurns: state.conversationTurns.map((turn: any) => ({ ...turn, id: turnId })),
      });
    }, { storeUrl, destination });
    await t("open-validation-visual-canvas").click();
    await expect(t("canvas-vv-stage-image")).toBeVisible();
    await expect(t("canvas-vv-region")).toHaveCount(0);
    await expect(t("canvas-vv-note-count")).toHaveCount(0);
    await t("return-to-conversation").click();
  }
});

test("full Canvas starts a long screenshot list at a readable size and can still fit all rows", async ({ page }) => {
  await installCapsuleFixtureStartup(page);
  await seedValidationVisuals(page, "dark", "en", "many");
  await mockScreenshotAssets(page);
  const t = (id: string) => page.getByTestId(id);
  await t("open-validation-visual-canvas").click();
  await t("open-full-canvas").click();
  const notes = t("canvas-note-card");
  await expect(notes).toHaveCount(6);
  await expect(notes.first()).toBeInViewport({ ratio: .99 });
  await expect(t("canvas-workspace").locator(".canvas-visual-label").first()).toHaveText("Browser Check");
  await notes.first().locator(".canvas-card-heading h3").click();
  const prompt = t("canvas-node-prompt-bar");
  await expect(prompt).toBeVisible();
  await expect.poll(async () => {
    const bar = (await prompt.boundingBox())!;
    return (await notes.nth(1).boundingBox())!.y - bar.y - bar.height;
  }).toBeGreaterThan(8);
  await expect(notes.last()).not.toBeInViewport();
  await t("canvas-inspector").getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "Fit canvas", exact: true }).click();
  await expect(notes.last()).toBeInViewport({ ratio: .99 });
});

test("full Canvas renders captured notes and returns to the same private annotations", async ({ page }, info) => {
  await page.setViewportSize({ width: 1900, height: 1040 });
  await installCapsuleFixtureStartup(page);
  const observation = "- **按钮**与页脚重叠\n- 建议增加 `18px` 间距";
  await seedValidationVisuals(page, "light", "zh", "pair", observation);
  await mockScreenshotAssets(page);
  const t = (id: string) => page.getByTestId(id);
  await t("open-validation-visual-canvas").click();
  for (const index of [0, 1]) {
    await t("canvas-vv-frame-tab").nth(index).click();
    await t("canvas-vv-annotate").click();
    await page.keyboard.press("ArrowRight");
    await t("canvas-vv-annotation").fill(`仅预览批注 ${index}`);
  }
  await t("open-full-canvas").click();
  const note = t("canvas-note-card").filter({ hasText: "建议增加" });
  await note.locator(".canvas-card-heading h3").click();
  const inspector = t("canvas-inspector");
  await expect(inspector.getByText("Checkout · Demo Store", { exact: true })).toHaveCount(1);
  await expect(note.getByText("Checkout · Demo Store", { exact: true })).toHaveCount(1);
  await expect(inspector.locator('[data-markdown-heading-level="3"]')).toHaveText("Checkout · Demo Store");
  await expect(inspector.locator("li strong")).toContainText(["按钮"]);
  await expect(inspector.locator("li code").filter({ hasText: "18px" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("saved-board"))).toContain("建议增加");
  expect(await page.evaluate(() => sessionStorage.getItem("saved-board"))).not.toContain("仅预览批注");
  // Edge labels scale with the graph, but the note prompt and inspector use screen pixels.
  const workspace = t("canvas-workspace");
  const labels = workspace.locator(".canvas-visual-label");
  await expect(labels).toHaveText(["浏览器验证", "浏览器验证"]);
  for (const [width, height] of [[1900, 1040], [1440, 900], [1080, 768]]) {
    await page.setViewportSize({ width, height });
    await expect(t("right-panel")).toBeHidden();
    await expect.poll(() => workspace.evaluate(root => {
      const boxes = (selector: string) => Array.from(root.querySelectorAll(selector), el => el.getBoundingClientRect())
        .sort((a, b) => a.top - b.top);
      const images = boxes(".canvas-asset-card");
      const notes = boxes(".canvas-note-card");
      const labels = boxes(".canvas-visual-label");
      const [prompt] = boxes(".canvas-prompt-bar");
      const [details] = boxes(".canvas-inspector");
      return {
        labelsClear: labels.every((label, i) => label.left >= images[i].right + 8 && label.right <= notes[i].left - 8),
        promptClear: prompt.top >= notes[0].bottom && prompt.bottom + 8 <= notes[1].top,
        inspectorClear: Math.max(notes[0].right, prompt.right) + 8 <= details.left,
      };
    }), { message: `Screenshot layout at ${width} × ${height}` }).toEqual({
      labelsClear: true, promptClear: true, inspectorClear: true,
    });
    await workspace.screenshot({
      path: info.outputPath(width === 1900 ? "full-canvas-notes.png" : `full-canvas-${width}.png`), animations: "disabled",
    });
  }
  await t("canvas-reopen-preview").click();
  await t("canvas-vv-mode-compare").click();
  await expect(t("canvas-vv-annotation").first()).toHaveValue("仅预览批注 0");
  await expect(t("canvas-vv-annotation").last()).toHaveValue("仅预览批注 1");
});

test("quote all annotated frames from comparison in screenshot order, preserving the draft", async ({ page }, info) => {
  await installCapsuleFixtureStartup(page);
  const { passPng, failPng } = await seedValidationVisuals(page, "light");
  const t = (id: string) => page.getByTestId(id);
  const draft = t("composer-textarea");
  await draft.fill("根据下列截图修改。");
  await t("open-validation-visual-canvas").click();
  const note = t("canvas-vv-annotation");
  const draw = async (x: number, y: number, endX: number, endY: number) => {
    const img = (await t("canvas-vv-stage-image").last().boundingBox())!;
    await page.mouse.move(img.x + img.width * x, img.y + img.height * y);
    await page.mouse.down();
    await page.mouse.move(img.x + img.width * endX, img.y + img.height * endY);
    await page.mouse.up();
  };
  await t("canvas-vv-annotate").click();
  await draw(.68, .62, .94, .76);
  await note.fill("第二张按钮改大");
  await t("canvas-vv-frame-tab").first().click();
  await expect(note).toHaveCount(0);
  await t("canvas-vv-annotate").click();
  await draw(.03, .84, .96, .97);
  await note.fill("第一张页脚下移");
  await t("canvas-vv-mode-compare").click();
  const left = t("canvas-vv-compare-left");
  const right = t("canvas-vv-compare-right");
  await expect(left.getByRole("textbox")).toHaveValue("第一张页脚下移");
  await expect(right.getByRole("textbox")).toHaveValue("第二张按钮改大");
  await right.getByTestId("canvas-vv-annotation-add").click();
  await draw(.07, .18, .31, .28);
  await right.getByRole("textbox").fill("第二张标题加粗");
  await expect(t("canvas-vv-note-count")).toHaveText(["1", "2"]);
  await t("canvas-vv-mode-single").click();
  await expect(t("canvas-vv-region")).toHaveCount(2);
  await expect(note).toHaveValue("第二张标题加粗");
  await t("canvas-vv-mode-compare").click();
  await left.getByRole("combobox").selectOption("1");
  await expect(left.getByTestId("canvas-vv-region")).toHaveCount(2);
  await expect(right.getByRole("textbox")).toHaveValue("第一张页脚下移");
  await expect(draft).toHaveValue("根据下列截图修改。");
  await t("canvas-answer-view").screenshot({ path: info.outputPath("compare-annotations.png"), animations: "disabled" });
  await t("quote-annotated-frames").click();
  await expect(t("canvas-workspace")).toHaveCount(0);
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue(/根据下列截图修改。[^]*browser-fail-1\.png[^]*x=3%[^]*第一张页脚下移[^]*browser-pass-2\.png[^]*x=68%[^]*第二张按钮改大[^]*第二张标题加粗/);
  await expect(draft).toHaveValue(/截图 #1 → 附件 #1[^]*截图 #2 → 附件 #2/);
  await expect(page.locator("img[alt^='pasted-']")).toHaveCount(2);
  await expect(page.locator("img[alt='pasted-0']")).toHaveAttribute("src", failPng);
  await expect(page.locator("img[alt='pasted-1']")).toHaveAttribute("src", passPng);
  await t("compare-validation-visual-canvas").click();
  await expect(left.getByTestId("canvas-vv-region")).toHaveCount(2);
  await expect(right.getByRole("textbox")).toHaveValue("第一张页脚下移");
  await t("quote-annotated-frames").click();
  await expect.poll(async () => (await draft.inputValue()).split("第一张页脚下移").length).toBe(3);
  await expect(page.locator("img[alt^='pasted-']")).toHaveCount(2);
});

test("batch quote skips unmarked screenshots, packs overflow and reports a full composer", async ({ page }, info) => {
  await installCapsuleFixtureStartup(page);
  await seedValidationVisuals(page, "light", "zh", "many");
  const t = (id: string) => page.getByTestId(id);
  await t("open-validation-visual-canvas").click();
  const tabs = t("canvas-vv-frame-tab");
  await expect(tabs).toHaveCount(6);
  for (const frame of [6, 5, 4, 2, 1]) {
    await tabs.nth(frame - 1).click();
    await t("canvas-vv-annotate").click();
    await page.keyboard.press("ArrowLeft");
    await t("canvas-vv-annotation").fill(`意见 ${frame}`);
  }
  await tabs.nth(2).click();
  await t("canvas-vv-mode-compare").click();
  await expect(t("canvas-vv-compare-right").getByRole("combobox")).toHaveValue("2");
  await expect(t("quote-annotated-frames")).toContainText("5 张");
  await t("quote-annotated-frames").click();
  const draft = t("composer-textarea");
  await expect(draft).toHaveValue(/意见 1[^]*意见 2[^]*意见 4[^]*意见 5[^]*意见 6/);
  await expect(draft).not.toHaveValue(/checkout-3\.png|截图 #3/);
  await expect(draft).toHaveValue(/截图 #4 → 附件 #3[^]*截图 #5 → 附件 #4（拼图 #5）[^]*截图 #6 → 附件 #4（拼图 #6）/);
  const images = page.locator("img[alt^='pasted-']");
  await expect(images).toHaveCount(4);
  await expect(images.last()).toHaveAttribute("src", /^data:image\/jpeg;base64,/);
  const sheet = await images.last().evaluate(async (image: HTMLImageElement) => {
    await image.decode();
    return { width: image.naturalWidth, height: image.naturalHeight };
  });
  expect(sheet.height).toBeGreaterThan(sheet.width);
  await info.attach("numbered-sheet", { body: Buffer.from((await images.last().getAttribute("src"))!.split(",")[1], "base64"), contentType: "image/jpeg" });
  await expect(draft).toBeFocused();
  await t("validation-visual-filmstrip-item").nth(2).click();
  await t("compare-validation-visual-canvas").click();
  const pane = t("canvas-vv-compare-right");
  await expect(pane.getByRole("combobox")).toHaveValue("2");
  await pane.getByTestId("canvas-vv-annotate").click();
  await page.keyboard.press("ArrowRight");
  await pane.getByRole("textbox").fill("补充第三张");
  await t("quote-annotated-frames").click();
  await expect(draft).toHaveValue(/补充第三张[^]*未附上的截图：截图 #3 · .*checkout-3\.png/);
  await expect(images).toHaveCount(4);
  await expect(draft).toBeFocused();
  await t("compare-validation-visual-canvas").click();
  await expect(pane.getByRole("textbox")).toHaveValue("补充第三张");
});

test("damaged and repeated screenshots keep their original frame numbers", async ({ page }) => {
  await installCapsuleFixtureStartup(page);
  const { passPng, failPng } = await seedValidationVisuals(page, "dark");
  const result = await page.evaluate(async ({ passPng, failPng }) => {
    const url = "/src/lib/canvasDraftImages.ts";
    const { packCanvasDraftImages } = await import(url);
    const { added, mapping, unavailable } = await packCanvasDraftImages([
      { frameNumber: 2, dataUrl: passPng, path: "original.png" },
      { frameNumber: 3, dataUrl: "data:image/png;base64,AAAA", path: "corrupt.png" },
      { frameNumber: 5, dataUrl: failPng, path: "attached.png" },
      { frameNumber: 6, dataUrl: passPng, path: "copy.png" },
    ], [failPng], "en");
    return { addedOriginal: added.length === 1 && added[0] === passPng, mapping, unavailable };
  }, { passPng, failPng });
  expect(result).toEqual({
    addedOriginal: true,
    mapping: ["Frame #2 → Attachment #2", "Frame #5 → Attachment #1", "Frame #6 → Attachment #2"],
    unavailable: ["Frame #3 · corrupt.png"],
  });
});

test("Multiple screenshot regions keep independent notes and quote the remaining regions in order", async ({ page }, info) => {
  await installCapsuleFixtureStartup(page);
  await seedValidationVisuals(page, "light");
  const t = (id: string) => page.getByTestId(id);
  await t("open-validation-visual-canvas").click();
  await t("canvas-vv-annotate").click();
  const note = t("canvas-vv-annotation");
  const select = t("canvas-vv-annotation-select");
  const draw = async (x: number, y: number, text: string) => {
    const box = (await t("canvas-vv-stage-image").boundingBox())!;
    await page.mouse.move(box.x + box.width * x, box.y + box.height * y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * (x + .2), box.y + box.height * (y + .1), { steps: 4 });
    await page.mouse.up();
    await expect(note).toHaveValue("");
    await note.fill(text);
  };
  await draw(.1, .2, "调整标题");
  await draw(.4, .3, "对齐金额");
  await draw(.7, .6, "加宽按钮");
  await expect(t("canvas-vv-region")).toHaveCount(3);
  await expect(select).toHaveCount(3);
  await select.first().click();
  await expect(note).toHaveValue("调整标题");
  await note.fill("放大标题");
  await t("canvas-validation-visual-view").screenshot({ path: info.outputPath("multi-annotation.png"), animations: "disabled" });
  await t("canvas-vv-annotate").click();
  await expect(note).toHaveCount(0);
  await expect(t("canvas-vv-region")).toHaveCount(3);

  const composer = t("composer-textarea");
  const attachments = page.locator("img[alt^='pasted-']");
  await expect(composer).toHaveValue("");
  await t("quote-canvas-answer").click();
  await expect(composer).toHaveValue(/截图 #2[\s\S]*x=10%, y=20%[\s\S]*放大标题[\s\S]*x=40%, y=30%[\s\S]*对齐金额[\s\S]*x=70%, y=60%[\s\S]*加宽按钮/);
  await expect(composer).not.toHaveValue(/调整标题/);
  await expect(attachments).toHaveCount(0);

  await composer.fill("");
  await page.getByRole("button", { name: "编辑区域 2" }).click();
  await expect(note).toHaveValue("对齐金额");
  await t("canvas-vv-annotation-delete").click();
  await expect(t("canvas-vv-region")).toHaveCount(2);
  await expect(select).toHaveCount(2);
  await expect(page.getByRole("button", { name: "编辑区域 3" })).toBeVisible();
  await t("canvas-vv-attach-image-toggle").locator("input").check();
  await t("quote-canvas-answer").click();
  await expect(composer).toHaveValue(/x=10%, y=20%[\s\S]*放大标题[\s\S]*x=70%, y=60%[\s\S]*加宽按钮/);
  await expect(composer).not.toHaveValue(/对齐金额|x=40%, y=30%/);
  await expect(attachments).toHaveCount(1);
});

test.describe("Touch and keyboard annotations", () => {
  test.use({ hasTouch: true });
  for (const language of ["zh", "en"] as const) {
    test(`inline checks fit split widths, long addresses and large type (${language})`, async ({ page }, info) => {
      await page.setViewportSize({ width: 2100, height: 960 });
      await installCapsuleFixtureStartup(page);
      await seedValidationVisuals(page, "dark", language, "running");
      const card = page.getByTestId("validation-visual-capture");
      await card.getByTestId("validation-visual-filmstrip-item").first().click();
      const body = page.locator(".main-conversation-body");
      await expect(card).toHaveCSS("font-size", "20px");
      await expect(card.locator(".validation-visual-target")).toContainText("name-without-spaces");
      for (const width of [1000, 960, 880, 729, 660, 535, 480, 450, 344, 320, 280]) {
        // Exercise the capture at each requested width independently of the chat reading column.
        await body.evaluate((element, w) => {
          element.style.maxWidth = "none";
          element.style.width = w + "px";
        }, width);
        const outer = (await body.boundingBox())!;
        const box = (await card.boundingBox())!;
        expect(outer.width).toBeCloseTo(width, 0);
        expect(Math.abs(box.x + box.width / 2 - outer.x - outer.width / 2)).toBeLessThan(1);
        expect(await card.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        expect(await card.getByRole("group").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        for (const id of ["open-validation-visual-canvas", "compare-validation-visual-canvas"]) {
          const action = (await card.getByTestId(id).boundingBox())!;
          expect(action.x).toBeGreaterThanOrEqual(box.x);
          expect(action.x + action.width).toBeLessThanOrEqual(box.x + box.width);
          expect(action.height).toBeGreaterThanOrEqual(44);
        }
        if (width === 344 || width === 480) {
          await card.screenshot({ path: info.outputPath(`split-${width}.png`), animations: "disabled" });
        }
      }
    });
  }

  test("Narrow Canvas supports touch, cancellation and switching to comparison", async ({ page }, testInfo) => {
    await installCapsuleFixtureStartup(page);
    await seedValidationVisuals(page, "light", "en");
    const t = (id: string) => page.getByTestId(id);
    await page.getByRole("button", { name: "Close right panel" }).click();
    await t("open-validation-visual-canvas").click();
    const toggle = t("canvas-vv-annotate");
    await expect(toggle).toBeVisible();
    await page.setViewportSize({ width: 920, height: 900 });
    await toggle.tap();
    const image = t("canvas-vv-stage-image");
    const bounds = (await image.boundingBox())!;
    const touch = await page.context().newCDPSession(page);
    for (const [type, fraction] of [["touchStart", .2], ["touchMove", .6], ["touchEnd", 0]] as const) {
      await touch.send("Input.dispatchTouchEvent", { type, touchPoints: fraction
        ? [{ x: bounds.x + bounds.width * fraction, y: bounds.y + bounds.height * fraction }] : [] });
    }
    await touch.detach();
    const annotation = t("canvas-vv-annotation");
    await annotation.fill("Please move this control");
    await expect(t("canvas-vv-region")).toBeVisible();
    const editor = (await annotation.boundingBox())!;
    const receipt = (await t("canvas-vv-receipt-panel").boundingBox())!;
    expect(receipt.y).toBeGreaterThan(editor.y + editor.height);
    await page.screenshot({ path: testInfo.outputPath("canvas-touch-annotation.png") });
    await annotation.press("Escape");
    await expect(annotation).toHaveCount(0);
    await expect(toggle).toBeFocused();
    await expect(t("canvas-vv-region")).toHaveCount(1);
    await toggle.press("Enter");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Shift+ArrowDown");
    await expect(annotation).toHaveValue("");
    await annotation.fill("Only for this frame");
    await expect(t("canvas-vv-region")).toHaveCount(2);
    await t("canvas-vv-annotation-add").tap();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Enter");
    await expect(annotation).toBeFocused();
    await annotation.fill("Third note");
    await expect(t("canvas-vv-region")).toHaveCount(3);
    await t("canvas-vv-annotation-select").first().tap();
    await expect(annotation).toHaveValue("Please move this control");
    await t("canvas-vv-mode-compare").click();
    await expect(t("canvas-vv-compare-grid")).toBeVisible();
    await t("quote-canvas-answer").click();
    await expect(t("composer-textarea")).toHaveValue(/Checkout · Demo Store/);
    await expect(t("composer-textarea")).toHaveValue(/User annotation · Frame #2[^]*Please move this control[^]*Only for this frame[^]*Third note/);
  });
});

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
    await card.screenshot({ path: testInfo.outputPath(`multi-${theme}.png`), animations: "disabled" });

    if (theme === "dark" || theme === "light") {
      await page.screenshot({
        path: testInfo.outputPath(`chat-inline-filmstrip-${theme}.png`),
        animations: "disabled",
      });
    }

    // 2. Switching frames inline in filmstrip does NOT auto-open Canvas
    await card.getByTestId("validation-visual-filmstrip-item").first().click();
    await expect(card).toHaveAttribute("data-visual-status", "failed");
    await expect(card.getByText("Confirm Order 按钮与底部页脚存在 18px 纵向重叠")).toBeVisible();
    await expect(page.getByTestId("canvas-workspace")).toHaveCount(0);

    // Switch back to the latest frame and open the single-frame review.
    await card.getByTestId("validation-visual-filmstrip-item").nth(1).click();
    const openCanvasBtn = card.getByTestId("open-validation-visual-canvas");
    await openCanvasBtn.click();

    // 3. Right-side Canvas validation visual inspector opens on explicit click
    await expect(page.getByTestId("canvas-workspace")).toBeVisible();
    await expect(page.getByTestId("canvas-validation-visual-view")).toBeVisible();
    await expect(page.getByTestId("canvas-vv-receipt-panel")).toBeVisible();
    await expect(page.getByTestId("canvas-vv-observation-panel")).toBeVisible();
    await expect(page.getByTestId("canvas-vv-stage-image")).toBeVisible();
    await expect(page.getByTestId("canvas-vv-frame-tab").nth(1)).toHaveAttribute("aria-pressed", "true");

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
