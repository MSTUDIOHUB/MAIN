import { expect, test, type Locator, type Page } from "@playwright/test";

async function seedOverflowingSidebar(page: Page, themeMode: "dark" | "light") {
  await page.addInitScript(({ seedThemeMode }) => {
    window.localStorage.clear();
    const workspace = "/tmp/e2e-sidebar-scrollbar";
    const globalKey = "__MAIN_GLOBAL_CHAT__";
    const now = Date.now();
    const makeSession = (id: number, title: string, offset: number, active = false) => {
      const iso = new Date(now - offset).toISOString();
      return {
        id,
        title,
        date: iso,
        updatedAt: iso,
        updatedAtMs: now - offset,
        active,
        storageStatus: "temporary",
        recordingDisabled: true,
        messages: [],
      };
    };

    const projectSessions = Array.from({ length: 20 }, (_, i) =>
      makeSession(1000 + i, `Workspace Session ${i + 1}`, (i + 1) * 1_000, i === 0),
    );
    const globalSessions = Array.from({ length: 15 }, (_, i) =>
      makeSession(2000 + i, `Global Chat ${i + 1}`, (i + 1) * 1_000, i === 0),
    );

    window.localStorage.setItem("local-agent-ide", JSON.stringify({
      state: {
        config: {
          language: "zh",
          workflowMode: "chat",
          sessionRecordingEnabled: false,
          themeMode: seedThemeMode,
          activeProfile: "local",
          local: {
            provider: "LM Studio",
            endpoint: "http://127.0.0.1:1234/v1",
            model: "test-model",
            contextLimit: 16384,
            apiKey: "",
          },
        },
        currentWorkspace: workspace,
        selectedWorkspace: workspace,
        currentSessionId: projectSessions[0].id,
        workspaces: [
          { path: workspace, name: "ScrollProject", addedAt: now - 10_000, lastActiveAt: now - 10_000 },
        ],
        activeSessionByWorkspace: { [workspace]: projectSessions[0].id, [globalKey]: globalSessions[0].id },
        sessionsByWorkspace: {
          [workspace]: projectSessions,
          [globalKey]: globalSessions,
        },
        taskFlow: [],
        agentMessages: [],
        conversationTurns: [],
        currentTurnId: null,
        selectedMainModeKey: "main_mode",
        pendingRunDecision: null,
        pendingRunDecisionResolver: null,
        agentStatus: "idle",
        isGenerating: false,
        runtimeBySessionKey: {},
      },
      version: 0,
    }));

    let callbackId = 1;
    const callbacks = new Map<number, unknown>();
    const internals = ((window as any).__TAURI_INTERNALS__ ??= {});
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener: () => {} };
    internals.transformCallback = (callback: unknown) => {
      const id = callbackId++;
      callbacks.set(id, callback);
      return id;
    };
    internals.unregisterCallback = (id: number) => callbacks.delete(Number(id));
    internals.metadata ??= {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" },
    };
    internals.invoke = async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "plugin:event|listen") return callbackId++;
      if (cmd === "plugin:event|unlisten") return null;
      if (cmd === "list_all_session_snapshots" || cmd === "list_legacy_session_files") return [];
      if (cmd === "cleanup_legacy_image_studio_outputs") return { removedDirectories: 0 };
      if (cmd === "get_system_memory") return { total_gb: 32, available_gb: 24 };
      if (cmd === "get_workspace_root") return workspace;
      if (cmd === "set_workspace_root" || cmd === "canonicalize_workspace_path") return String(args?.path ?? workspace);
      if (cmd === "list_project_sessions" || cmd === "rebuild_project_sessions_index") {
        return String(args?.workspace ?? "") === workspace ? projectSessions : globalSessions;
      }
      if (cmd === "save_project_session") return args?.session ?? {};
      if (cmd === "load_project_session_meta") {
        const id = Number(args?.sessionId ?? args?.id);
        return [...projectSessions, ...globalSessions].find((s) => s.id === id) ?? projectSessions[0];
      }
      if (cmd === "load_project_session_detail") {
        const id = Number(args?.sessionId ?? args?.id);
        const session = [...projectSessions, ...globalSessions].find((s) => s.id === id) ?? projectSessions[0];
        return {
          ...session,
          runtimeSnapshot: {
            taskFlow: [],
            agentMessages: [],
            conversationTurns: [],
            selectedMainModeKey: "main_mode",
            planArtifacts: [],
            planTasks: [],
            planExecutionEvidenceLedger: [],
            planExecutionEvidenceCount: 0,
            planStage: "idle",
            isPlanApproved: false,
          },
        };
      }
      if (cmd === "get_git_status") return { isRepo: false, gitAvailable: true, clean: true };
      if (cmd === "main_update_status") return { status: "idle" };
      return null;
    };
  }, { seedThemeMode: themeMode });
}

async function scrollbarColor(locator: Locator): Promise<string> {
  return locator.evaluate((el) => getComputedStyle(el).scrollbarColor);
}

test("macOS keeps MAIN and the sidebar actions together below the window controls", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "MacIntel" }));
  await seedOverflowingSidebar(page, "light");
  await page.goto("/");
  const brand = page.getByTestId("workbench-surface-menu-button");
  await expect(brand).toBeVisible();
  const mark = (await brand.boundingBox())!;
  expect(mark.y).toBeCloseTo(40, 0);
  expect(mark.x).toBeLessThan(24);
  for (const id of ["sidebar-search-toggle", "collapse-sidebar"]) {
    const action = (await page.getByTestId(id).boundingBox())!;
    expect(action.x).toBeGreaterThan(mark.x + mark.width);
    expect(action.y + action.height / 2).toBeCloseTo(mark.y + mark.height / 2, 0);
  }
  await page.getByTestId("collapse-sidebar").click();
  await page.getByTestId("expand-sidebar").click();
  await expect(brand).toBeVisible();
  expect((await brand.boundingBox())!.y).toBeCloseTo(mark.y, 0);
});

test("search is an icon until opened and can find older sessions without expanding all history", async ({ page }) => {
  await seedOverflowingSidebar(page, "light");
  await page.goto("/");
  const search = page.getByTestId("sidebar-search");
  const toggle = page.getByTestId("sidebar-search-toggle");
  const project = page.getByTestId("sidebar-workspace-list");
  const history = project.getByTestId("sidebar-more-history");
  await expect(toggle).toBeVisible();
  await expect(search).toHaveCount(0);
  await expect(history).toContainText("15");
  await expect(project.getByTestId("session-item-1019")).toHaveCount(0);
  await toggle.click();
  await expect(search).toBeFocused();
  await toggle.click();
  await expect(search).toHaveCount(0);
  await toggle.click();
  await search.fill("session 20");
  await expect(project.getByTestId("session-item-1019")).toBeVisible();
  await expect(history).toHaveCount(0);
  await search.fill("global chat 15");
  await expect(page.getByTestId("session-item-2014")).toBeVisible();
  await search.press("Escape");
  await expect(toggle).toBeFocused();
  await expect(search).toHaveCount(0);
  await expect(history).toContainText("15");
  await history.click();
  await page.getByTestId("collapse-sidebar").click();
  await expect(page.getByTestId("workspace-sidebar")).toBeHidden();
  await page.getByTestId("expand-sidebar").click();
  await expect(history).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".main-conversation-header").getByTestId("model-settings-button")).toBeVisible();
  await expect(page.getByTestId("composer-input-toolbar").getByTestId("model-settings-button")).toHaveCount(0);
});

for (const themeMode of ["dark", "light"] as const) {
  test(`sidebar workspace and chat scrollbars auto-hide in ${themeMode} theme`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await seedOverflowingSidebar(page, themeMode);
    await page.goto("/");

    const workspaceList = page.getByTestId("sidebar-workspace-list");
    const chatList = page.getByTestId("sidebar-chat-list");
    await expect(workspaceList).toBeVisible();
    await expect(chatList).toBeVisible();

    await workspaceList.getByTestId("sidebar-more-history").click();
    // Ensure both lists genuinely overflow so scrollbars exist.
    await expect.poll(async () =>
      workspaceList.evaluate((el) => el.scrollHeight > el.clientHeight),
    ).toBe(true);
    await expect.poll(async () =>
      chatList.evaluate((el) => el.scrollHeight > el.clientHeight),
    ).toBe(true);

    for (const [label, list, sessionSelector] of [
      ["workspace", workspaceList, '[data-testid="session-item-1001"]'],
      ["chat", chatList, '[data-testid="session-item-2001"]'],
    ] as const) {
      // 1. Hidden at rest with pointer outside the sidebar.
      await page.mouse.move(600, 300);
      await expect.poll(() => scrollbarColor(list), {
        message: `${label} scrollbar should be transparent at rest`,
      }).toMatch(/^rgba\(0, 0, 0, 0\)/);

      // 2. Revealed on hover.
      await list.hover();
      await expect.poll(() => scrollbarColor(list), {
        message: `${label} scrollbar should appear on hover`,
      }).not.toMatch(/^rgba\(0, 0, 0, 0\)/);

      // 3. Clicking a session with the mouse must not keep scrollbar stuck open once pointer leaves.
      await page.locator(sessionSelector).click();
      await page.mouse.move(600, 300);
      await expect.poll(() => scrollbarColor(list), {
        message: `${label} scrollbar should hide after mouse click and pointer leave`,
      }).toMatch(/^rgba\(0, 0, 0, 0\)/);

      // 4. Scrolling sets data-scrolling="true" and reveals thumb, then auto-hides after idle delay.
      await list.evaluate((el) => {
        el.scrollTop = 60;
        el.dispatchEvent(new Event("scroll", { bubbles: false }));
      });
      await expect(list).toHaveAttribute("data-scrolling", "true");
      await expect.poll(() => scrollbarColor(list), {
        message: `${label} scrollbar should appear while scrolling`,
      }).not.toMatch(/^rgba\(0, 0, 0, 0\)/);

      await page.waitForTimeout(1_100);
      await expect(list).not.toHaveAttribute("data-scrolling", "true");
      await expect.poll(() => scrollbarColor(list), {
        message: `${label} scrollbar should auto-hide after scroll idle`,
      }).toMatch(/^rgba\(0, 0, 0, 0\)/);
    }
  });
}
