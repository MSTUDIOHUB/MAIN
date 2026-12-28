import { expect, test, type Page } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

const fixtureUrl = "/?e2eScenario=awaiting-choice";

async function seedScreenshot(page: Page, theme: string, restore: boolean) {
  await page.goto(restore ? "/" : fixtureUrl);
  if (restore) await expect(page.getByTestId("chat-empty-state")).toBeVisible();
  else await expect.poll(() => page.evaluate(async () => {
    const url = performance.getEntriesByType("resource")
      .filter((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)?.name;
    if (!url) return false;
    const { useAppStore } = await import(url);
    return useAppStore.getState().harnessRunMarker?.runId === "run-e2e-awaiting-choice";
  })).toBe(true);

  return await page.evaluate(async ({ theme, restore }) => {
    const storageKey = "unity-game-view-projection-fixture";
    const saved = restore ? JSON.parse(sessionStorage.getItem(storageKey)!) : null;
    const url = performance.getEntriesByType("resource")
      .filter((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts").at(-1)?.name
      || saved?.storeUrl || "/src/store/useAppStore.ts";
    const { useAppStore, buildSessionRuntimeSnapshotFromStoreState, buildRestoredSessionRuntimePatch } = await import(url);
    const { createPersistedImageThumbnail } = await import("/src/utils/imageUtils.ts");
    const state = useAppStore.getState();
    const config = { ...state.config, workflowMode: "edit", themeMode: theme, language: "zh" };

    if (restore) {
      const { snapshot, workspace, sessionKey, sessionEpoch, sessionId } = saved;
      const restored = buildRestoredSessionRuntimePatch({
        snapshot, fallbackState: state, workspacePath: workspace, expectedSessionKey: sessionKey, expectedSessionEpoch: sessionEpoch,
      });
      useAppStore.setState({ ...restored, config, currentWorkspace: workspace, selectedWorkspace: workspace, currentSessionId: sessionId });
      return snapshot.taskFlow.find((block: any) => block.variant === "unity_game_view_capture").image.thumbnailDataUrl;
    }

    const { turnId, runId, sessionKey } = state.harnessRunMarker;
    const workspace = state.currentWorkspace;
    const sessionEpoch = state.planLifecycle.sessionEpoch;
    const canvas = document.createElement("canvas");
    canvas.width = 680;
    canvas.height = 360;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#152038";
    context.fillRect(0, 0, 680, 360);
    for (let row = 0; row < 4; row++) {
      for (let column = 0; column < 8; column++) {
        context.fillStyle = ["#fb7185", "#fdba74", "#f6e376", "#86efac"][row];
        context.fillRect(40 + column * 76, 58 + row * 25, 68, 18);
      }
    }
    context.fillStyle = "#c8d9f5";
    context.fillRect(274, 320, 132, 10);
    context.beginPath();
    context.arc(340, 305, 8, 0, 2 * Math.PI);
    context.fill();
    const previewDataUrl = canvas.toDataURL("image/png");
    const thumbnailDataUrl = await createPersistedImageThumbnail(previewDataUrl, [512, 256, 96]);
    const taskFlow = [
      { id: 1, type: "user", turnId, content: "验证 Unity 游戏" },
      { id: 2, type: "tool", turnId, runId, toolCallId: "capture", toolName: "capture_unity_game_view", target: "", toolStatus: "executed", status: "done" },
      { id: 3, type: "system", turnId, variant: "unity_game_view_capture", content: "", image: {
        id: "unity-game-view:capture", kind: "image", label: "Unity 游戏画面", status: "ready", previewDataUrl, thumbnailDataUrl,
      } },
      { id: 4, type: "agent", turnId, visibility: "assistant_update", content: "已检查画面。" },
      { id: 5, type: "agent", turnId, visibility: "assistant_final", content: "用户已取消，本回合已完成收口。" },
    ];
    const conversationTurns = state.conversationTurns.map((turn: any) => ({ ...turn, mode: "edit",
      displayIntent: "execute", status: "done", collapsed: true, processCollapsed: true,
      blockIds: taskFlow.map((block) => block.id), runtimeOutcome: { status: "completed", resultKind: "canceled", reason: "user_cancelled", runId },
    }));
    const current = { ...state, config, taskFlow, conversationTurns, activeActionRequest: null, pendingToolCall: null, runtimeV2Checkpoints: {},
      isGenerating: false, agentStatus: "idle", harnessRunMarker: { ...state.harnessRunMarker, status: "completed" } };
    const snapshot = buildSessionRuntimeSnapshotFromStoreState(current);
    if (JSON.stringify(snapshot).includes(previewDataUrl)) throw new Error("Full screenshot leaked into session history");
    sessionStorage.setItem(storageKey, JSON.stringify({ snapshot, workspace, sessionKey, sessionEpoch, sessionId: state.currentSessionId, storeUrl: url }));
    useAppStore.setState(current);
    return previewDataUrl;
  }, { theme, restore });
}

for (const theme of ["light", "dark", "black"]) {
  test(`Unity Game View remains visible in a canceled turn in ${theme}`, async ({ page }, testInfo) => {
    await installCapsuleFixtureStartup(page);
    const livePreview = await seedScreenshot(page, theme, false);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const screenshot = page.getByTestId("unity-game-view-capture");
    await expect(screenshot).toHaveCount(1);
    const img = screenshot.getByRole("img", { name: "Unity 游戏画面" });
    await expect.poll(() => img.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
    await screenshot.screenshot({ path: testInfo.outputPath(`unity-game-view-${theme}.png`) });
    const previewButton = screenshot.getByRole("button", { name: "预览 Unity 游戏画面" });
    await previewButton.click();
    await expect(page.getByTestId("user-image-preview")).toHaveAttribute("src", livePreview);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("user-image-preview-modal")).toHaveCount(0);

    const restoredThumbnail = await seedScreenshot(page, theme, true);
    await expect(screenshot).toHaveCount(1);
    await expect(img).toHaveAttribute("src", restoredThumbnail);
    expect(restoredThumbnail).not.toBe(livePreview);
    await previewButton.click();
    await expect(page.getByTestId("user-image-preview")).toHaveAttribute("src", restoredThumbnail);
    await page.keyboard.press("Escape");
    const review = page.getByTestId("open-validation-visual-canvas");
    await expect(review).toHaveAccessibleName("查看与批注");
    await expect(page.getByTestId("compare-validation-visual-canvas")).toHaveCount(0);
    await review.click();
    await expect(page.getByTestId("canvas-vv-stage-image")).toHaveAttribute("src", restoredThumbnail);
    await page.getByTestId("return-to-conversation").click();
    await expect(review).toBeFocused();
  });
}
