import { expect, test } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

test.use({ deviceScaleFactor: 2 });

const commands = [
  "ls -la /workspace/PodcraftProjects/ 2>/dev/null && find /workspace/PodcraftProjects -name project.timeline.json",
  ...["segments", "punctuation", "transcript"].map(key =>
    `python3 -c "import json\nd = json.load(open('/workspace/PodcraftProjects/episode-01/project.timeline.json'))\nprint(len(d['${key}']))"`),
];

for (const theme of ["light", "dark", "black"]) {
  test(`activity groups preserve full commands, distinct results and copy in ${theme}`, async ({ page }, testInfo) => {
    await installCapsuleFixtureStartup(page);
    await page.goto("/?e2eScenario=read-context-interleaved");
    await expect(page.getByTestId("turn-process-archive-toggle")).toBeVisible();
    await page.evaluate(async ({ commands, theme }) => {
      const url = performance.getEntriesByType("resource").find(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
      const { useAppStore } = await import(url);
      const state = useAppStore.getState();
      const turn = state.conversationTurns[0];
      const tool = { turnId: turn.id, type: "tool", status: "done", toolStatus: "executed" };
      const taskFlow = [
        state.taskFlow[0],
        { ...tool, id: 401, toolName: "read_file", target: "project.timeline.json", message: "[]" },
        ...commands.map((target, i) => ({
          ...tool, id: 410 + i, toolName: "run_command", target, why: `对 \`${target}\` 执行 run_command`,
          message: JSON.stringify({ command: target, stdout: `observation-${i}`, stderr: "", exitCode: 0 }),
        })),
        { ...tool, id: 421, toolName: "replace_in_file", target: "src/preview.ts",
          diff: { old: "const n = 12;", new: "const n = 16;", path: "src/preview.ts" } },
        { ...tool, id: 422, toolName: "run_command", target: "node artifacts/_repro-punct.mjs",
          toolStatus: "failed", status: "error", toolOutcome: "failed", toolIssueSummary: "退出码 1",
          message: "执行失败，原始输出已保留在调试详情中。", diagnosticDetails: "AssertionError: unexpected punctuation" },
        state.taskFlow.at(-1),
      ];
      useAppStore.setState({
        config: { ...state.config, themeMode: theme, chatFontSize: 16 },
        conversationTurns: [{ ...turn, blockIds: taskFlow.map(item => item.id) }], taskFlow,
      });
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async (text: string) => { (window as any).__copiedCommand = text; },
      }});
    }, { commands, theme });

    const archive = page.getByTestId("turn-activity-archive");
    await archive.getByTestId("turn-process-archive-toggle").click();
    const group = archive.getByTestId("turn-archive-step").filter({ hasText: "已运行 4 条命令" });
    const toggle = group.getByTestId("turn-archive-step-toggle");
    await expect(toggle).not.toContainText(/运行 null|project\.timeline|运行 python/);
    await toggle.click();
    const rows = group.getByTestId("activity-tool-row");
    await expect(rows).toHaveCount(4);
    const previewEnds = await rows.evaluateAll(items => items.slice(1).map(item => {
      const end = item.querySelector('[data-testid="turn-archive-step-intent"] span:last-child')!;
      return end.scrollWidth <= end.clientWidth ? end.textContent : null;
    }));
    expect(previewEnds).toEqual([expect.stringContaining("segments"), expect.stringContaining("punctuation"), expect.stringContaining("transcript")]);
    await expect(group).not.toContainText(/运行命令：|完成|AI 申请|observation-|目的：/);
    await expect(archive.getByText("命令执行失败")).toBeVisible();
    await page.mouse.move(0, 0);
    await archive.screenshot({ path: testInfo.outputPath(`activity-${theme}.png`) });

    for (const [index, command] of commands.entries()) {
      const row = rows.nth(index);
      const cmd = row.getByTestId("turn-archive-step-intent");
      await row.getByTestId("activity-copy-command").click();
      expect(await page.evaluate(() => (window as any).__copiedCommand)).toBe(command);
      const expand = row.getByRole("button", { name: /运行命令/ });
      await expand.click();
      expect(await cmd.textContent()).toBe(command);
      await expect(row).toContainText(`observation-${index}`);
      await expect(group.locator("pre")).toHaveCount(1);
      await expand.click();
    }
    const edit = archive.getByTestId("turn-archive-step").filter({ hasText: "已编辑" });
    await edit.getByTestId("turn-archive-step-toggle").click();
    await expect(edit.getByRole("button", { name: "查看 Diff" })).toBeVisible();
    await page.setViewportSize({ width: 620, height: 900 });
    await rows.nth(1).getByRole("button", { name: /运行命令/ }).click();
    await expect(rows.nth(1)).toContainText("observation-1");
    expect(await archive.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await rows.evaluateAll(els => els.every(el => el.scrollWidth <= el.clientWidth + 1))).toBe(true);
    await archive.screenshot({ path: testInfo.outputPath(`activity-narrow-${theme}.png`) });
  });
}
