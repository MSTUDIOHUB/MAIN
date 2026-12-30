import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (!window.sessionStorage.getItem("__CODELY_E2E_STORAGE_RESET__")) {
      window.localStorage.clear();
      window.sessionStorage.setItem("__CODELY_E2E_STORAGE_RESET__", "1");
    }
    let callback = 0;
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener() {} };
    (window as any).__TAURI_INTERNALS__ ??= {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: () => ++callback,
      unregisterCallback() {},
      invoke: async (command: string, args?: Record<string, unknown>) => {
        if (command === "plugin:event|listen") return ++callback;
        if (command === "list_all_session_snapshots" || command === "list_legacy_session_files" ||
            command === "list_project_sessions" || command === "rebuild_project_sessions_index") return [];
        if (command === "cleanup_legacy_image_studio_outputs") return { removedDirectories: 0 };
        if (command === "set_workspace_root") return args?.path;
        if (command === "save_project_session") return args?.session;
        return null;
      },
    };
  });
});

test("sidebar remove last workspace clears ChatArea and shows global empty state", async ({
  page,
}) => {
  await page.goto("/?e2eScenario=sidebar-remove-last-workspace");
  await page.waitForFunction(() => (window as any).__CODELY_E2E__?.initialized);

  // Verify initial state: workspace is active, session has content
  const snapshot = await page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.());
  expect(snapshot?.workspace).toBe("/tmp/e2e-sidebar-remove-last");
  expect(snapshot?.sessionCount).toBe(1);
  expect(snapshot?.currentSessionId).toBe(999601);
  expect(snapshot?.taskFlowBlocks).toBeGreaterThan(0);

  // Verify sidebar shows the workspace
  const workspaceRow = page.getByTestId("sidebar-workspace-row").filter({ hasText: "E2E Sidebar Remove Last" }).first();
  await expect(workspaceRow).toBeVisible();

  await workspaceRow.getByRole("button", { name: "更多" }).click();
  await page.getByRole("menuitem", { name: "从工作区移除" }).click();
  const confirmation = page.getByTestId("workspace-action-confirmation");
  await expect(confirmation).toContainText("E2E Sidebar Remove Last");
  await expect(workspaceRow).toBeVisible();
  await confirmation.getByRole("button", { name: "确认移除" }).click();
  await expect(confirmation).toBeHidden();

  // Verify ChatArea is cleared: taskFlow should be empty
  await expect
    .poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().taskFlowBlocks ?? -1))
    .toBe(0);

  // Verify currentSessionId is null
  await expect
    .poll(async () => page.evaluate(() => (window as any).__CODELY_E2E__?.getSnapshot?.().currentSessionId))
    .toBe(null);

  await expect(page.getByTestId("chat-empty-state")).toBeVisible();
  await expect(workspaceRow).toHaveCount(0);
});
