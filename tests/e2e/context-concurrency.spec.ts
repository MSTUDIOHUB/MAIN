import { expect, test } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

test("local concurrency estimates follow pressure while the manual cap stays visible", async ({ page }, testInfo) => {
  await installCapsuleFixtureStartup(page);
  await page.goto("/?e2eScenario=process-display");
  await page.getByTestId("model-settings-button").click();
  const estimate = page.getByTestId("context-concurrency-estimate");
  const select = page.getByTestId("local-concurrency-select");
  const note = page.getByTestId("context-concurrency-note");
  await page.evaluate(() => {
    const ipc = (window as any).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    ipc.invoke = (cmd: string, args: unknown) => cmd === "get_system_memory"
      ? Promise.resolve(ipc.memory)
      : invoke(cmd, args);
  });
  for (const [theme, pressure, available] of [
    ["light", "normal", 3], ["dark", "warning", 24], ["black", "critical", 24],
  ] as const) {
    await page.getByTestId("settings-tab-appearance").click();
    await page.getByTestId(`theme-mode-${theme}`).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const english = theme === "black";
    if (english) {
      await page.getByTestId("settings-tab-general").click();
      await page.locator("#settings-language").selectOption("en");
      await expect(page.getByTestId("settings-tab-appearance")).toHaveText("Appearance");
    }
    await page.evaluate(({ pressure, available }) => {
      (window as any).__TAURI_INTERNALS__.memory = {
        total_bytes: 64 * 1024 ** 3, available_bytes: available * 1024 ** 3, pressure_level: pressure,
      };
    }, { pressure, available });
    await page.getByTestId("settings-tab-context").click();
    await expect(page.getByTestId("context-system-memory")).toContainText(`${available}.0 GB`);
    const count = pressure === "normal" ? 1 : 0;
    await expect(estimate).toContainText(english ? "Est. 0 concurrent subagents" : `预估可并行 ${count} 个子智能体`);
    await expect(note).toContainText(english ? "critical" : pressure === "normal" ? "尝试 1 个子智能体" : "警告");
    await select.selectOption("4");
    await expect(estimate).toContainText(english ? "Manual cap" : "手动上限 3 个");
    await expect(note).toContainText(english ? "Auto currently estimates 0" : `自动模式当前预估 ${count} 个`);
    await expect(note).toBeVisible();
    await note.locator("..").screenshot({ path: testInfo.outputPath(`concurrency-${theme}.png`), animations: "disabled" });
    await select.selectOption("");
  }
  await page.getByTestId("settings-tab-general").click();
  await page.evaluate(() => {
    (window as any).__TAURI_INTERNALS__.memory = { total_gb: 64, available_gb: 0 };
  });
  await page.getByTestId("settings-tab-context").click();
  await expect(note).toContainText("Memory pressure is unavailable");
  await expect(estimate).toContainText("Est. 0 concurrent subagents");
});
