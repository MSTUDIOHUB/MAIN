import { expect, test } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

test("background compression panel and manual local concurrency cap are removed from settings", async ({ page }) => {
  await installCapsuleFixtureStartup(page);
  await page.goto("/?e2eScenario=process-display");
  await page.getByTestId("model-settings-button").click();
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await expect(page.getByTestId("settings-tab-context")).toHaveCount(0);
  await expect(page.getByTestId("local-concurrency-select")).toHaveCount(0);
  await expect(page.getByTestId("settings-tab-local")).toBeVisible();
});
