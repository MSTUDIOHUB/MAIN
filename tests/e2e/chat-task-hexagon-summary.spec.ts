import { expect, test } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

test.beforeEach(({ page }) => installCapsuleFixtureStartup(page));

test("ChatArea folds process & updates, keeps hexagon tasks above full conclusion, and skips tasks on simple turns", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/?e2eScenario=chat-task-hexagon-summary");

  const turn1 = page.locator('section[data-turn-id="e2e-hex-turn-1"]');
  const turn2 = page.locator('section[data-turn-id="e2e-hex-turn-2"]');
  const turn3 = page.locator('section[data-turn-id="e2e-hex-turn-3"]');

  // 1. Simple 1-step inspection Turn 1: process folded, zero Task cards/hexagons, full final visible.
  const turn1Archive = turn1.getByTestId("turn-activity-archive");
  await expect(turn1Archive).toBeVisible();
  await expect(turn1Archive.getByTestId("turn-process-archive-toggle")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(turn1).not.toContainText("正在读取 Icons.tsx 检查导出结构。");
  await expect(turn1.getByTestId("turn-task-progress-card")).toHaveCount(0);
  await expect(turn1.getByTestId("studio-hex-checkbox")).toHaveCount(0);
  await expect(turn1.getByTestId("assistant-final")).toContainText("Icons.tsx 采用具名组件导出");

  // 2. Daily Q&A Turn 2: no process archive, no Task card, direct answer.
  await expect(turn2.getByTestId("turn-activity-archive")).toHaveCount(0);
  await expect(turn2.getByTestId("turn-task-progress-card")).toHaveCount(0);
  await expect(turn2.getByTestId("studio-hex-checkbox")).toHaveCount(0);
  await expect(turn2.getByTestId("assistant-final")).toContainText("15px × 18px");

  // 3. Complex multi-step repair Turn 3:
  // 3a. Intermediate updates and tools are folded inside turn-activity-archive.
  const turn3Archive = turn3.getByTestId("turn-activity-archive");
  const turn3ArchiveToggle = turn3Archive.getByTestId("turn-process-archive-toggle");
  await expect(turn3ArchiveToggle).toHaveAttribute("aria-expanded", "false");
  await expect(turn3).not.toContainText("我将先梳理 ChatArea 里的过程归档逻辑");
  await expect(turn3).not.toContainText("已完成任务模型与折叠逻辑更新，正在执行类型检查验证。");

  // Expand turn-activity-archive and step details to confirm standard icons (0 hexagons) and folded updates.
  await turn3ArchiveToggle.click();
  await expect(turn3ArchiveToggle).toHaveAttribute("aria-expanded", "true");
  await expect(turn3Archive.getByTestId("studio-hex-checkbox")).toHaveCount(0);
  const archiveSteps = turn3Archive.getByTestId("turn-archive-step");
  expect(await archiveSteps.count()).toBeGreaterThan(0);
  await archiveSteps.nth(0).getByTestId("turn-archive-step-toggle").click();
  await expect(turn3Archive).toContainText("我将先梳理 ChatArea 里的过程归档逻辑");
  await turn3ArchiveToggle.click();
  await expect(turn3ArchiveToggle).toHaveAttribute("aria-expanded", "false");

  // 3b. Retained high-level Task Checklist Card above final conclusion with M STUDIO hexagon checkboxes.
  const turn3TaskCard = turn3.getByTestId("turn-task-progress-card");
  await expect(turn3TaskCard).toBeVisible();
  await expect(turn3TaskCard.getByTestId("turn-task-list-toggle")).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  const turn3TaskList = turn3TaskCard.getByTestId("turn-task-list");
  await expect(turn3TaskList).toBeVisible();
  await expect(turn3TaskList.getByTestId("turn-task-item")).toHaveCount(4);

  const hexCheckboxes = turn3TaskList.getByTestId("studio-hex-checkbox");
  await expect(hexCheckboxes).toHaveCount(4);
  for (let i = 0; i < 4; i += 1) {
    await expect(hexCheckboxes.nth(i)).toHaveAttribute("data-hex-status", "completed");
    await expect(hexCheckboxes.nth(i)).toHaveClass(/theme-text/);
  }
  const hexPathData = await hexCheckboxes.nth(0).locator("path").nth(1).getAttribute("d");
  expect(hexPathData).toContain("M136.178 184.276");

  // 3c. Full unfolded conclusion (no truncation/mask) + standalone changed files card below conclusion.
  const turn3Final = turn3.getByTestId("assistant-final");
  await expect(turn3Final).toBeVisible();
  await expect(turn3Final).toContainText("已完成 ChatArea 过程折叠与六边形 Task 清单重构");
  await expect(turn3Final).toContainText("最终结论完整直出");
  await expect(turn3.getByTestId("turn-summary-disclosure-toggle")).toHaveCount(0);
  await expect(turn3.locator(".turn-summary-collapsed-mask")).toHaveCount(0);
  await expect(turn3.getByTestId("turn-changes-toggle")).toBeVisible();

  // Verify visual ordering: folded process bar -> retained task checklist -> unfolded final conclusion.
  const archiveBox = await turn3Archive.boundingBox();
  const taskBox = await turn3TaskCard.boundingBox();
  const finalBox = await turn3Final.boundingBox();
  expect(archiveBox).not.toBeNull();
  expect(taskBox).not.toBeNull();
  expect(finalBox).not.toBeNull();
  expect(archiveBox!.y + archiveBox!.height).toBeLessThanOrEqual(taskBox!.y + 2);
  expect(taskBox!.y + taskBox!.height).toBeLessThanOrEqual(finalBox!.y + 2);

  // Scroll Turn 3 cleanly into view above the bottom composer and capture screenshot.
  await turn3.evaluate((el) => {
    el.scrollIntoView({ block: "start", behavior: "instant" });
  });
  await page.waitForTimeout(150);
  await page.locator('[data-testid="chat-scroll-container"]').screenshot({
    path: "/Users/michael/.gemini/antigravity/brain/ce4b95d4-b6c0-4c90-a758-0720181fb447/chatarea_hexagon_task_summary.png",
  });
});
