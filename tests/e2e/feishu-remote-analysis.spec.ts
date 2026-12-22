import { expect, test } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

test.beforeEach(async ({ page }) => {
  await installCapsuleFixtureStartup(page);
});

test("Feishu remote analysis remains a titled workspace Turn without inferred choice buttons", async ({ page }) => {
  await page.goto("/?e2eScenario=feishu-remote-analysis");

  await expect(page.getByTestId("turn-state-anchor")).toHaveCount(1);
  await expect(page.getByTestId("turn-intent-badge-analyze")).toHaveCount(0);
  await expect(page.getByText("检查html版本和pygame版本的界面差别")).toBeVisible();
  await expect(page.getByText(/High score loaded from .*highscore\.json.* file/)).toBeVisible();
  await expect(page.getByTestId("execution-capsule-awaiting-choice")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-reply-option-0")).toHaveCount(0);

  await expect
    .poll(async () =>
      page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().currentTurnIntent ?? null),
    )
    .toBe("analyze");
});
