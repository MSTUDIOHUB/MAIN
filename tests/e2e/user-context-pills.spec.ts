import { expect, test, type Page } from "@playwright/test";
import { encodeSkillDraft } from "../../src/lib/skillMentions";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

test.beforeEach(async ({ page }) => {
  await installCapsuleFixtureStartup(page);
});

test("@ files, attachments, and screenshots render as compact user context pills", async ({ page }) => {
  await page.goto("/?e2eScenario=user-context-pills");

  const pillRow = page.getByTestId("user-context-pill-row");
  await expect(pillRow).toBeVisible();
  await expect(page.getByTestId("user-context-inline-summary")).toHaveCount(0);

  const pills = page.getByTestId("user-context-pill");
  await expect(pills).toHaveCount(4);
  await expect(pills.nth(0)).toHaveText("App.tsx");
  await expect(pills.nth(0)).toHaveAttribute("title", "/tmp/e2e-user-context-pills/src/App.tsx");
  await expect(pills.nth(1)).toContainText("report.csv");
  await expect(pills.nth(1)).toContainText("失败");
  await expect(pills.nth(2)).toContainText("截图 1");
  await expect(pills.nth(3)).toContainText("截图 2");

  await expect(page.locator("img.max-h-48")).toHaveCount(0);
  await expect(page.locator('img[alt^="user-image"]')).toHaveCount(0);
  const thumbnail = page.getByTestId("user-context-image-thumbnail");
  await expect(thumbnail).toHaveCount(1);
  await expect(thumbnail).toHaveAttribute(
    "src",
    "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
  );
  const thumbnailBox = await thumbnail.boundingBox();
  expect(thumbnailBox).not.toBeNull();
  expect(thumbnailBox!.width).toBeLessThanOrEqual(40);
  expect(thumbnailBox!.height).toBeLessThanOrEqual(32);
  const deliveryStatus = page.getByTestId("visual-context-delivery-status");
  await expect(deliveryStatus).toHaveCount(1);
  await expect(deliveryStatus).toHaveAttribute("data-status", "delivered");
  await expect(deliveryStatus).toHaveAttribute("data-recognition", "observed");
  await expect(deliveryStatus).toContainText("模型已报告截图观察");
  await expect(deliveryStatus).toContainText("截图中可见文件、附件和两张截图上下文胶囊");

  await pills.nth(2).click();
  await expect(page.getByTestId("user-image-preview-modal")).toBeVisible();
  const fullPreview = page.getByTestId("user-image-preview");
  await expect(fullPreview).toBeVisible();
  await expect(fullPreview).toHaveAttribute(
    "src",
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
  );

  const snapshot = await page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.());
  expect(snapshot.userContextItems[0].label).toBe("src/App.tsx");
  expect(snapshot.userContextItems.map((item: { kind: string }) => item.kind)).toEqual([
    "mention",
    "attachment",
    "image",
    "image",
  ]);
  expect(snapshot.userBlockImagesCount).toBe(1);
  expect(snapshot.agentMessageSummaries[0].hasImage).toBe(true);
  expect(snapshot.agentMessageSummaries[0].text).toContain("[attached_file]");
});

async function setSentMessage(page: Page, content: string, paths: string[] = [], manual = "") {
  await page.evaluate(async ({ content, paths, manual }) => {
    const store = performance.getEntriesByType("resource")
      .find(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts");
    const { useAppStore } = await import(store!.name);
    const state = useAppStore.getState();
    const { turnId } = state.taskFlow.find((block: any) => block.type === "user");
    let runtimeV2Checkpoints = {};
    if (manual) {
      const runtime = await import("/src/lib/runtime-v2/index.ts");
      const workspaceKey = state.currentWorkspace;
      const sessionKey = `${workspaceKey}:${state.currentSessionId}`;
      const aggregate = runtime.transition(null, {
        type: "turn.admitted", schemaVersion: runtime.RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: 0, at: 1,
        eventId: "sent-message", strategy: "analyze", objective: content, constraints: [], acceptanceCriteria: [],
        turn: { workspaceKey, sessionKey, sessionEpoch: "sent-message", turnId, clientSubmissionId: turnId },
        knowledgeContext: { state: "standby", query: "", hits: [], note: "",
          references: [{ kind: "base", kbId: "unity", indexRevision: "1", label: manual }] },
      });
      const checkpoint = runtime.createRuntimeV2Checkpoint({ aggregate, revision: aggregate.nextSequence, updatedAt: aggregate.updatedAt });
      runtimeV2Checkpoints = runtime.serializeRuntimeV2CheckpointMap({ [turnId]: checkpoint });
    }
    useAppStore.setState({
      runtimeV2Checkpoints,
      config: { ...state.config, chatFontSize: 16 },
      taskFlow: state.taskFlow.map((block: any) => block.type === "user" ? {
        ...block, content, images: [],
        contextItems: paths.map(path => ({ id: path, kind: "mention", label: path, path, status: "ready" })),
      } : block),
    });
  }, { content, paths, manual });
}

test.describe("sent context pills", () => {
  test.use({ deviceScaleFactor: 2 });

  test("separates selected Skills from the instruction and the bound manual", async ({ page }, testInfo) => {
    await page.goto("/?e2eScenario=user-context-pills");
    const row = page.getByTestId("user-context-pill-row");
    await expect(row).toBeVisible();
    const message = page.getByTestId("user-message-content");
    const bubble = row.locator("..");
    const pills = row.getByTestId("user-skill-pill");
    const skill = { name: "unity-pipeline", reference: "s:abc12345" };
    const instruction = "请查看Unity console里的一些黄色警告，看看怎么解决？";
    await setSentMessage(page, encodeSkillDraft(instruction, [skill]), [], "Unity 6000.7 官方文档");
    await expect(message).toHaveJSProperty("textContent", instruction);
    await expect(pills).toHaveText([skill.name]);
    await expect(pills.getByRole("button")).toHaveCount(0);
    await expect(bubble.getByTestId("knowledge-evidence")).toContainText("手册已绑定，按需查阅 · Unity 6000.7 官方文档");
    await page.evaluate(() => (window as any).__CODELY_E2E__.setTheme("blue"));
    for (const theme of ["dark", "light", "black"] as const) {
      await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await bubble.screenshot({ path: testInfo.outputPath(`skill-${theme}.png`), animations: "disabled" });
    }
    const longName = "很长的技能名称-unity-editor-console-investigation";
    await page.setViewportSize({ width: 900, height: 780 });
    await page.evaluate(() => (window as any).__CODELY_E2E__.setThemeMode("dark"));
    await setSentMessage(page, encodeSkillDraft("保留 $HOME 和 $unity-pipeline", [
      skill, skill, { name: longName, reference: "s:abc12346" },
    ]), ["Assets/Scripts/MonoSingleton.cs"]);
    await expect(message).toHaveText("保留 $HOME 和 $unity-pipeline");
    await expect(pills).toHaveText([skill.name, longName]);
    await expect(pills.last()).toHaveAttribute("title", `技能 · ${longName}`);
    await expect(row.getByTestId("user-context-pill")).toHaveText("MonoSingleton.cs");
    await expect.poll(() => row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await bubble.screenshot({ path: testInfo.outputPath("skill-mixed.png"), animations: "disabled" });
    await setSentMessage(page, encodeSkillDraft("", [skill]));
    await expect(message).toHaveCount(0);
    await expect(pills).toHaveText([skill.name]);
    await expect(row).toHaveCSS("margin-top", "0px");
    await setSentMessage(page, `正文中的 ${encodeSkillDraft("", [skill])} 保留在原处`);
    await expect(message).toHaveText("正文中的 $unity-pipeline 保留在原处");
    await expect(row).toHaveCount(0);
  });

  test("keeps names, extensions and distinguishing directories visible across themes", async ({ page }, testInfo) => {
    await page.goto("/?e2eScenario=user-context-pills");
    await expect(page.getByTestId("user-context-pill-row")).toBeVisible();
    const setFiles = (paths: string[]) => setSentMessage(page, "修复编译错误和所有的代码错误", paths);
    const pills = page.getByTestId("user-context-pill");
    const bubble = page.getByTestId("user-message-content").locator("..");
    const file = "Assets/MFramework/Data/DataTable.cs";
    await setFiles([file]);
    await page.evaluate(() => (window as any).__CODELY_E2E__.setTheme("blue"));
    for (const theme of ["dark", "light", "black"] as const) {
      await page.evaluate(mode => (window as any).__CODELY_E2E__.setThemeMode(mode), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(pills).toHaveText("DataTable.cs");
      await expect(pills).toHaveAttribute("title", file);
      await bubble.screenshot({ path: testInfo.outputPath(`mention-${theme}.png`), animations: "disabled" });
    }
    await page.setViewportSize({ width: 900, height: 780 });
    await setFiles(["Assets/Client/Data/Model.cs", "Assets/Server/Data/Model.cs",
      "Assets/Scripts/VeryLongFileNameThatWouldNormallyHideTheExtension.cs"]);
    await expect(pills.nth(0)).toContainText("Client/Data");
    await expect(pills.nth(1)).toContainText("Server/Data");
    const extension = pills.nth(2).getByText(".cs", { exact: true });
    await expect(extension).toBeVisible();
    expect(await extension.evaluate(el => {
      const stem = el.previousElementSibling!;
      const pill = el.closest('[data-testid="user-context-pill"]')!;
      return stem.scrollWidth > stem.clientWidth && el.getBoundingClientRect().right <= pill.getBoundingClientRect().right;
    })).toBe(true);
    await bubble.screenshot({ path: testInfo.outputPath("mentions-multiple.png"), animations: "disabled" });
  });
});
