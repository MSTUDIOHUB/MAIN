import { expect, test } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

test("conversation width follows the chat pane and remembers the reader's choice", async ({ page }) => {
  await installCapsuleFixtureStartup(page);
  await page.setViewportSize({ width: 2260, height: 980 });
  await page.goto("/?e2eScenario=process-display");
  const chat = page.locator('[data-workbench-panel="chat"]');
  const history = chat.locator(".main-conversation-body");
  const composer = page.getByTestId("composer-shell");
  const width = async (element: typeof chat) => (await element.boundingBox())!.width;
  const openSettings = async () => {
    await page.getByTestId("model-settings-button").click();
    await page.getByTestId("settings-tab-appearance").click();
  };
  await expect(history).toBeVisible();
  const initialWidth = await width(history);
  expect(initialWidth).toBeGreaterThan((await width(chat)) * 0.65);
  expect(await width(composer)).toBeCloseTo(initialWidth, 0);

  await openSettings();
  const slider = page.getByTestId("chat-width-slider");
  await slider.fill("57");
  const customWidth = (await width(chat)) * 0.57;
  await expect.poll(() => width(history)).toBeCloseTo(customWidth, 0);
  await expect.poll(() => width(composer)).toBeCloseTo(customWidth, 0);
  await page.getByTestId("settings-close").click();
  await page.reload();
  await expect(history).toBeVisible();
  await expect.poll(() => width(history)).toBeCloseTo(customWidth, 0);

  const draft = page.getByTestId("composer-textarea");
  await draft.fill("这段草稿会随聊天区宽度改变而换行。".repeat(18));
  const originalHeight = (await draft.boundingBox())!.height;
  await page.setViewportSize({ width: 850, height: 820 });
  await expect.poll(() => width(composer)).toBeGreaterThan((await width(chat)) - 60);
  expect(await width(history)).toBeLessThanOrEqual(await width(chat));
  await expect.poll(async () => (await draft.boundingBox())!.height).toBeGreaterThan(originalHeight);
  expect(await draft.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThan(2);
  await page.setViewportSize({ width: 2260, height: 980 });
  await expect.poll(async () => (await draft.boundingBox())!.height).toBeCloseTo(originalHeight, 0);
  await openSettings();
  await expect(slider).toHaveValue("57");
  await page.getByTestId("chat-width-full").click();
  await expect.poll(() => width(history)).toBeGreaterThan((await width(chat)) - 60);
  await expect.poll(() => width(composer)).toBeGreaterThan((await width(chat)) - 60);
  await page.getByTestId("chat-width-auto").click();
  await expect.poll(() => width(history)).toBeCloseTo(initialWidth, 0);
});

test("panel dragging and transient execution updates avoid rewriting workbench preferences", async ({ page }) => {
  await installCapsuleFixtureStartup(page);
  await page.goto("/?e2eScenario=plan-reload-resume");
  await expect(page.getByTestId("plan-review-panel")).toBeVisible();

  const before = await page.evaluate(async () => {
    const source = performance.getEntriesByType("resource").find(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
    const { useAppStore } = await import(source) as typeof import("/src/store/useAppStore.ts");
    const writes: string[] = [];
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key === "local-agent-ide") writes.push(value);
      setItem.call(this, key, value);
    };
    const updateRuntime = () => {
      for (let index = 0; index < 8; index += 1) {
        useAppStore.setState({ agentMessages: [...useAppStore.getState().agentMessages] });
      }
    };
    Object.assign(window, { workbenchResizeFixture: { writes, store: useAppStore, updateRuntime } });
    return useAppStore.getState().rightPanelWidth;
  });

  const panel = page.getByTestId("right-panel");
  const divider = (await page.getByTestId("right-panel-resizer").boundingBox())!;
  await page.mouse.move(divider.x + divider.width / 2, divider.y + 100);
  await page.mouse.down();
  await page.mouse.move(divider.x - 45, divider.y + 100, { steps: 8 });
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeGreaterThan(before + 25);
  const during = await page.evaluate(() => {
    const { writes, store, updateRuntime } = (window as any).workbenchResizeFixture;
    const beforeUpdates = writes.length;
    updateRuntime();
    return { width: store.getState().rightPanelWidth, runtimeWrites: writes.length - beforeUpdates };
  });
  await page.mouse.up();
  expect.soft(during.width).toBe(before);
  expect.soft(during.runtimeWrites).toBe(0);
  const after = await page.evaluate(initialWidth => {
    const { writes, store } = (window as any).workbenchResizeFixture;
    const widthWrites = writes.filter((value: string) => JSON.parse(value).state?.rightPanelWidth !== initialWidth);
    return { width: store.getState().rightPanelWidth, writes: widthWrites.length,
      persisted: JSON.parse(localStorage.getItem("local-agent-ide") || "{}").state?.rightPanelWidth };
  }, before);
  expect(after.width).toBeGreaterThan(before + 25);
  expect(after.persisted).toBe(after.width);
  expect(after.writes).toBe(1);
});
