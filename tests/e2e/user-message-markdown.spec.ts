import { expect, test, type Page } from "@playwright/test";
import { sha256Hex } from "../../src/lib/sha256";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

test.beforeEach(async ({ page }) => {
  await installCapsuleFixtureStartup(page);
});

async function setSentMessage(page: Page, content: string) {
  await page.evaluate(async (nextContent) => {
    const store = performance.getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts");
    const { useAppStore } = await import(store!.name);
    const state = useAppStore.getState();
    useAppStore.setState({
      config: { ...state.config, chatFontSize: 15 },
      taskFlow: state.taskFlow.map((block: any) => (
        block.type === "user"
          ? { ...block, content: nextContent, images: [], contextItems: [] }
          : block
      )),
    });
  }, content);
}

test.describe("user message markdown", () => {
  test.use({ deviceScaleFactor: 2 });

  test("renders GFM tables, formatting, safe literal HTML, and workspace links across themes", async ({ page }, testInfo) => {
    await page.goto("/?e2eScenario=user-context-pills");
    const message = page.getByTestId("user-message-content");
    await expect(message).toBeVisible();

    const markdownPrompt = [
      "/可视化 绘制出以下的界面",
      "引用画布",
      "画面构成",
      "",
      "| 区域 | 内容 | 实现 |",
      "| --- | --- | --- |",
      "| 顶部 | 主题标题 + 双人 Logo | SVG 对话气泡头像（紫/金渐变） + `spring()` 入场动画 |",
      "| 中部 | 两位主持人 | `SpeakerStage size={320}` 并列，当前说话人呼吸高亮 |",
      "| 底部 | 大号字幕 | `CodeAwareCaptions`（`fontSize=56`），支持代码胶囊与高亮词 |",
      "",
      "## 补充要求",
      "- **粗体**、*斜体*、~~删除线~~",
      "- 检查 src/App.tsx 与 $HOME 和 $skill-a / $skill-b",
      "- [x] 已确认布局",
      "",
      "> [!TIP]",
      "> 保留 <button> 与 <script>alert(1)</script> 字面文本，拦截 [危险链接](javascript:alert(1)) 和 ![外链图片](https://invalid.example/pic.png)",
      "",
      "```ts",
      "const ratio = 16 / 9;",
      "```",
    ].join("\n");

    await setSentMessage(page, markdownPrompt);

    const bubble = message.locator("..");
    const firstParagraph = message.locator("p").first();
    const command = firstParagraph.getByTestId("user-command-pill");
    await expect(command).toHaveText("可视化");
    await expect(command.locator("svg")).toBeVisible();
    expect(await firstParagraph.textContent()).toBe("可视化 绘制出以下的界面\n引用画布\n画面构成");
    const tableRegion = message.getByTestId("user-markdown-table");
    await expect(tableRegion).toBeVisible();
    await expect(tableRegion.locator("thead th")).toHaveText(["区域", "内容", "实现"]);
    await expect(tableRegion.locator("tbody tr")).toHaveCount(3);
    await expect(tableRegion.locator("tbody code").first()).toHaveText("spring()");
    await expect(tableRegion.getByRole("button")).toHaveCount(0);

    await expect(message.locator('[data-markdown-heading-level="2"]')).toHaveText("补充要求");
    await expect(message.locator("strong").filter({ hasText: "粗体" })).toBeVisible();
    await expect(message.locator("em")).toHaveText("斜体");
    await expect(message.locator("del")).toHaveText("删除线");
    await expect(message.locator("li.task-list-item")).toContainText("已确认布局");
    await expect(message.locator("blockquote")).toContainText("TIP");
    await expect(message.locator("blockquote")).toContainText("<button>");
    await expect(message.locator("blockquote")).toContainText("<script>alert(1)</script>");
    await expect(message.locator("blockquote")).toContainText("危险链接");
    await expect(message.locator("script")).toHaveCount(0);
    await expect(message.locator("img")).toHaveCount(0);
    await expect(message.locator('a[href^="javascript:"]')).toHaveCount(0);
    await expect(message.locator("blockquote button")).toHaveCount(0);
    await expect(message).toContainText("$HOME");
    await expect(message).toContainText("$skill-a / $skill-b");

    const fileLink = message.getByTestId("chat-file-link");
    await expect(fileLink).toHaveAttribute("data-file-path", "src/App.tsx");
    await expect(fileLink).toHaveText("App.tsx");

    await page.evaluate(() => (window as any).__CODELY_E2E__.setTheme("blue"));
    for (const theme of ["dark", "light", "black"] as const) {
      await page.evaluate((mode) => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      expect(await bubble.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await bubble.screenshot({ path: testInfo.outputPath(`user-markdown-${theme}.png`), animations: "disabled" });
    }

    await page.setViewportSize({ width: 900, height: 780 });
    await page.locator(".main-conversation-body").evaluate((el) => {
      (el as HTMLElement).style.width = "380px";
    });
    expect(await bubble.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await bubble.screenshot({ path: testInfo.outputPath("user-markdown-narrow.png"), animations: "disabled" });
  });

  test("only decorates a leading Visualize command and preserves the user's spelling", async ({ page }) => {
    await page.goto("/?e2eScenario=user-context-pills");
    const message = page.getByTestId("user-message-content");
    await expect(message).toBeVisible();
    const pill = message.getByTestId("user-command-pill");
    await setSentMessage(page, "  /ViSuALiZe\n**Orbit**\n\n/可视化 示例");
    await expect(pill).toHaveText("ViSuALiZe");
    await expect(message.locator("strong")).toHaveText("Orbit");
    await setSentMessage(page, "/可视化");
    await expect(pill).toHaveText("可视化");

    for (const example of ["/可视化工具", "/visualize/a", "解释 /可视化", "`/visualize`", "> /可视化 示例", "普通消息\n\n/visualize example"]) {
      await setSentMessage(page, example);
      await expect(message).toContainText(example.replace(/[`>]/g, "").trim());
      await expect(pill).toHaveCount(0);
    }
  });

  test("preserves quote jump button inside Markdown blockquote and scrolls wide tables inside bubble", async ({ page }) => {
    await page.goto("/?e2eScenario=user-context-pills");
    const firstTurnId = await page.evaluate(async () => {
      const store = performance.getEntriesByType("resource")
        .find((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts");
      const { useAppStore } = await import(store!.name);
      const state = useAppStore.getState();
      const firstTurn = state.taskFlow.find((b: any) => b.type === "user")!;
      return firstTurn.turnId || "e2e-user-context-pills-turn";
    });
    const tag = sha256Hex(firstTurnId).slice(0, 10);
    await page.evaluate(async ({ turnId, tag }) => {
      const store = performance.getEntriesByType("resource")
        .find((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts");
      const { useAppStore } = await import(store!.name);
      const state = useAppStore.getState();
      const followUpTurnId = "follow-up-md-quote";
      const quotedPrompt = [
        "请继续",
        "",
        `> 引用 · #${tag}`,
        "> **重要**说明与 `inline_code`",
        "",
        "| Col1 | Col2 | Col3 | Col4 | Col5 |",
        "| --- | --- | --- | --- | --- |",
        `| ${"LongIdentifierValue_".repeat(3)} | B | C | D | E |`,
      ].join("\n");

      useAppStore.setState({
        conversationTurns: [
          {
            id: turnId,
            title: "原回复",
            createdAt: Date.now() - 1000,
            userPrompt: "原问题",
            status: "done",
            blockIds: state.taskFlow.map((b: any) => b.id),
          },
          {
            id: followUpTurnId,
            title: "引用追问",
            createdAt: Date.now(),
            userPrompt: quotedPrompt,
            status: "done",
            blockIds: [1001, 1002],
          },
        ],
        taskFlow: [
          ...state.taskFlow,
          { id: 1001, type: "user", turnId: followUpTurnId, content: quotedPrompt },
          { id: 1002, type: "agent", turnId: followUpTurnId, visibility: "assistant_final", content: "已收到。" },
        ],
      });
    }, { turnId: firstTurnId, tag });

    const lastMessage = page.getByTestId("user-message-content").last();
    const jumpButton = lastMessage.locator("blockquote").getByTestId("jump-to-quote");
    await expect(jumpButton).toHaveText("↖ 回到原回复");
    await expect(lastMessage.locator("blockquote strong")).toHaveText("重要");
    await expect(lastMessage.locator("blockquote code")).toHaveText("inline_code");

    const bubble = lastMessage.locator("..");
    const tableRegion = lastMessage.getByTestId("user-markdown-table");
    await expect(tableRegion).toBeVisible();
    expect(await bubble.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

    await jumpButton.click();
    await expect(page.locator(`section[data-turn-id="${firstTurnId}"]`)).toBeInViewport();
  });
});
