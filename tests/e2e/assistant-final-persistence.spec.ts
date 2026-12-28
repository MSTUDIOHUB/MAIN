import { expect, test } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

test.beforeEach(async ({ page }) => {
  await installCapsuleFixtureStartup(page);
  await page.addInitScript(() => {
    const resetKey = "__MAIN_E2E_ASSISTANT_FINAL_RESET__";
    if (window.sessionStorage.getItem(resetKey)) return;
    window.localStorage.clear();
    window.sessionStorage.removeItem("__MAIN_E2E_ASSISTANT_FINAL_SNAPSHOT__");
    window.sessionStorage.setItem(resetKey, "1");
  });
});

test("completed assistant final survives persistence reload without promoting non-completed turns", async ({ page }) => {
  await page.goto("/?e2eScenario=assistant-final-persistence");

  const completedFinal = page.locator(
    '[data-testid="assistant-final"][data-turn-id="assistant-final-completed"]',
  );
  await expect(completedFinal).toBeVisible();
  await expect(completedFinal).toContainText("持久化后的最终结论仍然可见。");
  await expect(page.getByTestId("assistant-final")).toHaveCount(1);

  for (const turnId of ["assistant-final-paused", "assistant-final-error", "assistant-final-pending"]) {
    await expect(page.locator(`[data-testid="assistant-final"][data-turn-id="${turnId}"]`)).toHaveCount(0);
  }
  await expect(page.getByText("暂停回合只显示检查点，不显示成功 final。")).toBeVisible();
  await expect(page.getByText("失败回合不会获得成功 final。")).toBeVisible();
  await expect(page.getByText("等待 handoff 的回合不会提前显示成功 final。")).toBeVisible();

  const persistedBeforeReload = await page.evaluate(() => JSON.parse(
    window.sessionStorage.getItem("__MAIN_E2E_ASSISTANT_FINAL_SNAPSHOT__") || "{}",
  ));
  expect(persistedBeforeReload.taskFlow).toEqual(expect.arrayContaining([
    expect.objectContaining({
      turnId: "assistant-final-completed",
      type: "agent",
      visibility: "assistant_final",
      content: "持久化后的最终结论仍然可见。",
    }),
  ]));

  await page.reload();

  await expect(completedFinal).toBeVisible();
  await expect(completedFinal).toContainText("持久化后的最终结论仍然可见。");
  await expect(page.getByTestId("assistant-final")).toHaveCount(1);
  for (const turnId of ["assistant-final-paused", "assistant-final-error", "assistant-final-pending"]) {
    await expect(page.locator(`[data-testid="assistant-final"][data-turn-id="${turnId}"]`)).toHaveCount(0);
  }
  await expect.poll(async () => page.evaluate(() =>
    (window as any).__CODELY_E2E__?.events?.[0]?.type || "",
  )).toBe("restored");
});

test("a historical visual belongs to its completed message and returns to it across later pauses and failures", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 650 });
  await page.goto("/?e2eScenario=assistant-final-persistence");
  await expect(page.getByTestId("assistant-final")).toBeVisible();
  await page.evaluate(() => {
    const key = "__MAIN_E2E_ASSISTANT_FINAL_SNAPSHOT__";
    const saved = JSON.parse(sessionStorage.getItem(key)!);
    for (const message of saved.taskFlow) {
      if (message.type !== "agent") continue;
      const answer = { view: "diagram", title: "状态 " + message.id,
        nodes: [{ id: "a", title: "起跳" }, { id: "b", title: "落地" }], edges: [{ from: "a", to: "b" }] };
      message.content += "\n\n```present_canvas\n" + JSON.stringify(answer) + "\n```";
      // Even an incorrectly tagged final from a non-completed turn is not eligible.
      if (message.id === 9302) message.visibility = "assistant_final";
    }
    saved.taskFlow.push({ ...saved.taskFlow[1], audience: "internal", id: 9999 });
    sessionStorage.setItem(key, JSON.stringify(saved));
  });
  await page.reload();
  const card = page.getByTestId("canvas-answer-capsule");
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute("data-message-id", "9102");
  const button = card.getByTestId("open-canvas-answer");
  await button.click();
  const view = page.getByTestId("canvas-answer-view");
  await expect(view.getByRole("heading", { name: "状态 9102" })).toBeVisible();
  await view.getByTestId("return-to-conversation").click();
  await expect(button).toBeFocused();
  await expect(button).toBeInViewport();
});
