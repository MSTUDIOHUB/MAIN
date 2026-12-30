import { expect, test } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

test.beforeEach(({ page }) => installCapsuleFixtureStartup(page));

test("completed read tools and commentary stay available in the archived timeline", async ({ page }) => {
  await page.goto("/?e2eScenario=read-context-collapse");

  await expect(page.getByTestId("live-turn-process-toggle")).toHaveCount(0);
  await expect(page.getByTestId("progress-block")).toHaveCount(0);
  const commentary = "已读取核心战斗上下文，失败项和写入项需要保持单独展示。";
  await expect(page.getByText(commentary)).not.toBeVisible();
  await expect(page.getByText("补充读取了 README 作为单项上下文，用于校验单项也能折叠。")).toBeVisible();

  const timeline = page.getByTestId("turn-activity-archive");
  await expect(timeline).toBeVisible();
  const toggle = timeline.getByTestId("turn-process-archive-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle.getByTestId("turn-activity-issues")).toContainText("失败 1");
  await toggle.click();
  const steps = timeline.getByTestId("turn-archive-step");
  // Successful reads, the failed read, the mutation and the later read retain
  // separate evidence/status groups rather than folding failure into success.
  await expect(steps).toHaveCount(4);
  await expect(steps.nth(0)).toContainText("BattleSceneConfigSO.cs");
  const firstGroup = steps.nth(0).getByTestId("turn-archive-step-toggle");
  await expect(firstGroup).toBeVisible();
  await expect(firstGroup).toContainText("已读取 10 项上下文");
  await expect(firstGroup).toContainText("+7");
  await expect(page.getByTestId("read-context-group-details")).toHaveCount(0);
  await expect(page.getByText("BattleActionQueue.cs")).not.toBeVisible();

  await firstGroup.click();

  await expect(firstGroup).not.toContainText("BattleSceneConfigSO.cs");
  const details = steps.nth(0).getByTestId("read-context-group-details");
  await expect(details).toBeVisible();
  await expect(steps.nth(0).getByTestId("read-context-item")).toHaveCount(10);
  await expect(details).toContainText("BattleActionQueue.cs");
  await expect(details).not.toContainText("MissingConfig.cs");

  await firstGroup.click();
  await expect(steps.nth(0).getByTestId("read-context-group-details")).toHaveCount(0);

  const secondGroup = steps.nth(3).getByTestId("turn-archive-step-toggle");
  await expect(secondGroup).toContainText("已读取 1 项上下文");
  await expect(secondGroup).toContainText("README.md");
  await secondGroup.click();
  await expect(steps.nth(3).getByTestId("read-context-item")).toContainText("README.md");
  await expect(steps.nth(1).getByTestId("turn-archive-step-intent")).toContainText("MissingConfig.cs");
  await expect(steps.nth(1)).toHaveAttribute("data-status", "failed");
  await expect(steps.nth(2)).toContainText("GeneratedBattleUnit.cs");
  await steps.nth(2).getByTestId("turn-archive-step-toggle").click();
  await expect(timeline).toContainText(commentary);
});
