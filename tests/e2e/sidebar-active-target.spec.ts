import { expect, test, type Page } from "@playwright/test";

type SidebarActiveScenario =
  | "global-active"
  | "global-switch-gap"
  | "project-with-background-global-pending"
  | "parallel-project-runs"
  | "empty-global"
  | "workspace-menu";

async function seedStaleSelectedWorkspace(
  page: Page,
  themeMode: "dark" | "light" | "black",
  scenario: SidebarActiveScenario = "global-active",
) {
  await page.addInitScript(({ seedThemeMode, seedScenario }) => {
    const shouldSeed = seedScenario !== "workspace-menu" || !sessionStorage.getItem("sidebar-menu-seeded");
    if (shouldSeed) window.localStorage.clear();

    const workspace = "/tmp/e2e-sidebar-stale-selected";
    const archive = "/tmp/Archive";
    const globalKey = "__MAIN_GLOBAL_CHAT__";
    const now = new Date("2026-05-31T08:00:00.000Z").toISOString();
    const projectSession = {
      id: 9101,
      title: "Project Session",
      date: now,
      updatedAt: now,
      updatedAtMs: Date.now() - 1_000,
      active: true,
      storageStatus: "temporary",
      recordingDisabled: true,
      messages: [],
    };
    const projectSessions = seedScenario === "parallel-project-runs"
      ? [projectSession, { ...projectSession, id: 9102, title: "Background Project Session", active: false }]
      : [projectSession];
    const archiveSession = { ...projectSession, id: 9103, title: "Archive Session" };
    const globalSession = {
      id: 9201,
      title: "Global Chat Session",
      date: now,
      updatedAt: now,
      updatedAtMs: Date.now(),
      active: true,
      storageStatus: "temporary",
      recordingDisabled: true,
      messages: [],
    };
    const globalSessions = seedScenario === "empty-global" ? [] : [globalSession];
    const currentWorkspace = seedScenario === "project-with-background-global-pending" || seedScenario === "parallel-project-runs" || seedScenario === "empty-global"
      ? workspace
      : "";
    const currentSessionId = currentWorkspace || seedScenario === "global-switch-gap" ? projectSession.id : globalSession.id;
    const backgroundGlobalRuntime = {
      taskFlow: [
        { id: 10, turnId: "global-pending-turn", type: "user", content: "Global background action" },
      ],
      agentMessages: [],
      contextMemoryState: null,
      conversationTurns: [{
        id: "global-pending-turn",
        userPrompt: "Global background action",
        title: "Global background action",
        mode: "plan",
        status: "awaiting_approval",
        summary: "",
        blockIds: [10],
        collapsed: false,
        createdAt: 1,
      }],
      currentTurnId: "global-pending-turn",
      selectedMainModeKey: "main_mode",
      pendingRunDecision: {
        kind: "intent_confirmation",
        source: "preflight",
        originalInput: "Global background action",
        originalImages: [],
        suggestedIntent: "execute",
        reason: "Background global chat needs a decision.",
        title: "Background global decision",
        options: [
          { id: "execute", label: "批准执行", value: "execute" },
          { id: "respond", label: "只回复", value: "respond" },
        ],
      },
      pendingRunDecisionResolver: null,
      isGenerating: false,
      agentStatus: "pending_review",
      abortController: null,
      elapsedTime: 0,
      pendingReviewResolve: null,
      pendingReviewTaskId: null,
      pendingToolCall: null,
    };

    if (seedScenario === "workspace-menu") sessionStorage.setItem("sidebar-menu-seeded", "1");
    if (shouldSeed) window.localStorage.setItem("local-agent-ide", JSON.stringify({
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
        currentWorkspace,
        selectedWorkspace: workspace,
        currentSessionId,
        workspaces: [
          { path: workspace, name: "DataFiles", addedAt: Date.now() - 2_000, lastActiveAt: Date.now() - 2_000 },
          ...(seedScenario === "workspace-menu" ? [{ path: archive, name: "Archive", addedAt: Date.now(), lastActiveAt: Date.now() }] : []),
        ],
        activeSessionByWorkspace: { [workspace]: projectSession.id, [globalKey]: globalSessions[0]?.id ?? null },
        sessionsByWorkspace: {
          [workspace]: projectSessions,
          ...(seedScenario === "workspace-menu" ? { [archive]: [archiveSession] } : {}),
          [globalKey]: globalSessions,
        },
        taskFlow: [
          { id: 1, turnId: "global-turn", type: "user", content: "Global Chat Session" },
          { id: 2, turnId: "global-turn", type: "agent", content: "Global reply", streaming: false },
        ],
        agentMessages: [],
        conversationTurns: [{
          id: "global-turn",
          userPrompt: "Global Chat Session",
          title: "Global Chat Session",
          mode: "chat",
          status: "done",
          summary: "Global reply",
          blockIds: [1, 2],
          collapsed: false,
          createdAt: 1,
        }],
        currentTurnId: "global-turn",
        selectedMainModeKey: "main_mode",
        pendingRunDecision: null,
        pendingRunDecisionResolver: null,
        agentStatus: "idle",
        isGenerating: false,
        runtimeBySessionKey: seedScenario === "project-with-background-global-pending"
          ? { [`${globalKey}:${globalSession.id}`]: backgroundGlobalRuntime }
          : {},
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
    const directoryPickerCalls: unknown[] = [];
    (window as any).__SIDEBAR_E2E_DIRECTORY_PICKER_CALLS__ = directoryPickerCalls;
    internals.invoke = async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "plugin:event|listen") return callbackId++;
      if (cmd === "plugin:event|unlisten") return null;
      if (cmd === "plugin:dialog|open") {
        directoryPickerCalls.push(args?.options);
        return seedScenario === "workspace-menu" ? archive : null;
      }
      if (cmd === "list_all_session_snapshots" || cmd === "list_legacy_session_files") return [];
      if (cmd === "cleanup_legacy_image_studio_outputs") return { removedDirectories: 0 };
      if (cmd === "get_system_memory") return { total_gb: 32, available_gb: 24 };
      if (cmd === "get_workspace_root") return "";
      if (cmd === "set_workspace_root" || cmd === "canonicalize_workspace_path") return String(args?.path ?? workspace);
      if (cmd === "list_project_sessions" || cmd === "rebuild_project_sessions_index") {
        if (sessionStorage.getItem(`sidebar-cleared:${args?.workspace}`)) return [];
        if (args?.workspace === archive) return [archiveSession];
        return String(args?.workspace ?? "") === workspace ? projectSessions : globalSessions;
      }
      if (cmd === "clear_project_sessions") {
        sessionStorage.setItem(`sidebar-cleared:${args?.workspace}`, "1");
        return null;
      }
      if (cmd === "save_project_session") return args?.session ?? {};
      if (cmd === "load_project_session_meta") return globalSession;
      if (cmd === "load_project_session_detail") return {
        ...globalSession,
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
      if (cmd === "get_git_status") return { isRepo: false, gitAvailable: true, clean: true };
      if (cmd === "main_update_status") return { status: "idle" };
      return null;
    };
  }, { seedThemeMode: themeMode, seedScenario: scenario });
}

async function setProjectRuntimeStatuses(
  page: Page,
  selected: "running" | "streaming" | "idle",
  background: "running" | "streaming" | "pending_review",
) {
  await page.evaluate(async ([selectedStatus, backgroundStatus]) => {
    const storeUrl = performance.getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts")?.name;
    if (!storeUrl) throw new Error("Missing app store module");
    const { useAppStore } = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
    const state = useAppStore.getState();
    if (selectedStatus === "idle") {
      state.updateRuntimeForSession(`${state.currentWorkspace}:9101`, { agentStatus: "running", isGenerating: true });
    }
    state.updateRuntimeForSession(`${state.currentWorkspace}:9102`, {
      agentStatus: backgroundStatus === "streaming" ? "idle" : backgroundStatus,
      isGenerating: backgroundStatus !== "pending_review",
    });
    useAppStore.setState({
      agentStatus: selectedStatus === "streaming" ? "idle" : selectedStatus,
      isGenerating: selectedStatus !== "idle",
    });
  }, [selected, background] as const);
}

for (const themeMode of ["dark", "light", "black"] as const) {
  test(`matches section headings to project names and shows an icon-only directory picker (${themeMode})`, async ({ page }, testInfo) => {
    await seedStaleSelectedWorkspace(page, themeMode);
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-theme", themeMode);

    const sidebar = page.getByTestId("workspace-sidebar");
    const addProject = sidebar.getByTestId("sidebar-add-workspace");
    const projectsHeading = sidebar.getByText("项目", { exact: true });
    const chatHeading = sidebar.getByText("聊天", { exact: true });
    const projectName = sidebar.getByText("DataFiles", { exact: true });
    await expect(projectsHeading).toHaveCount(1);
    await expect(projectsHeading.locator("../..")).toHaveCSS("border-bottom-width", "0px");
    await expect(chatHeading).toHaveCount(1);
    const projectNameFontSize = await projectName.evaluate((element) => getComputedStyle(element).fontSize);
    expect(projectNameFontSize).toBe("15px");
    await expect(sidebar.locator(".sidebar-session-title").first()).toHaveCSS("font-size", projectNameFontSize);
    await expect(projectsHeading).toHaveCSS("font-size", projectNameFontSize);
    await expect(chatHeading).toHaveCSS("font-size", projectNameFontSize);
    await expect(sidebar.getByText("工作区", { exact: true })).toHaveCount(0);
    await expect(sidebar).toHaveCSS("box-shadow", "none");
    await expect(addProject).toHaveAccessibleName("新项目");
    await expect(addProject).toHaveText("");
    await expect(addProject.locator("svg")).toBeVisible();
    const projectRow = sidebar.getByTestId("sidebar-workspace-row").first();
    await expect(projectRow).toBeVisible();
    const headerBox = await addProject.boundingBox();
    const projectBox = await projectRow.boundingBox();
    expect(projectBox!.y - (headerBox!.y + headerBox!.height)).toBe(8);
    await addProject.focus();
    await addProject.press("Enter");
    const calls = await page.evaluate(() => (window as any).__SIDEBAR_E2E_DIRECTORY_PICKER_CALLS__);
    expect(calls).toMatchObject([{ directory: true, multiple: false }]);
    await sidebar.screenshot({ path: testInfo.outputPath(`sidebar-projects-${themeMode}.png`) });
    await sidebar.getByRole("button", { name: "更多", exact: true }).click();
    const menu = page.getByRole("menu", { name: "DataFiles" });
    await expect(menu.getByRole("menuitem", { name: "新建会话", exact: true })).toBeFocused();
    await menu.screenshot({ path: testInfo.outputPath(`sidebar-project-menu-${themeMode}.png`) });
    await page.keyboard.press("End");
    await expect(menu.getByRole("menuitem", { name: "清空所有会话" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(sidebar.getByRole("button", { name: "更多", exact: true })).toBeFocused();
  });

  test(`global chat remains the only highlighted target when selectedWorkspace is stale (${themeMode})`, async ({ page }) => {
    await seedStaleSelectedWorkspace(page, themeMode);
    await page.goto("/");

    const workspaceRow = page.getByTestId("sidebar-workspace-row").filter({ hasText: "DataFiles" }).first();
    const chatList = page.getByRole("region", { name: "聊天会话" });
    const globalSessionRow = chatList.locator(':scope > [data-testid="session-item-9201"]');
    const projectSessionRow = page.getByTestId("session-item-9101");

    await expect(workspaceRow).toBeVisible();
    await expect(globalSessionRow).toBeVisible();
    await expect(projectSessionRow).toBeVisible();
    await expect(globalSessionRow).toHaveClass(/bg-\[#18181b\]/);
    await expect(globalSessionRow.locator(".sidebar-session-title")).toHaveText("Global Chat Session");
    await expect(globalSessionRow.locator(".sidebar-chat-icon")).toBeVisible();
    await expect(projectSessionRow.locator(".sidebar-chat-icon")).toHaveCount(0);
    await expect(workspaceRow.getByTestId("sidebar-workspace-icon")).not.toHaveClass(/theme-text/);

    const workspaceRowClasses = (await workspaceRow.getAttribute("class"))?.split(/\s+/) ?? [];
    const projectSessionRowClasses = (await projectSessionRow.getAttribute("class"))?.split(/\s+/) ?? [];
    expect(workspaceRowClasses).not.toContain("bg-[#18181b]");
    expect(projectSessionRowClasses).not.toContain("bg-[#18181b]");
  });

  test(`parallel project sessions display independent circular running indicators (${themeMode})`, async ({ page }, testInfo) => {
    await seedStaleSelectedWorkspace(page, themeMode, "parallel-project-runs");
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-theme", themeMode);

    const selected = page.getByTestId("session-item-9101");
    const background = page.getByTestId("session-item-9102");
    const selectedBackground = /(?:^|\s)bg-\[#18181b\](?:\s|$)/;
    const project = page.getByTestId("sidebar-workspace-row").filter({ has: page.getByText("DataFiles", { exact: true }) });
    await expect(project).toHaveAttribute("data-active", "true");
    await expect(project).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(selected).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(selected).toHaveClass(selectedBackground);
    await expect(background).toBeVisible();
    await expect(background).not.toHaveClass(selectedBackground);
    await expect(selected.locator(".sidebar-session-title")).toHaveText("Project Session");
    await expect(selected.locator(".sidebar-chat-icon")).toBeVisible();
    await expect(background.locator(":scope > :first-child")).toContainText("Background Project Session");
    await setProjectRuntimeStatuses(page, "running", "running");
    await expect(page.getByTestId("workspace-sidebar").locator(".sidebar-chat-icon")).toHaveCount(0);
    const selectedIndicator = selected.getByTestId("sidebar-session-running-icon");
    const backgroundIndicator = background.getByTestId("sidebar-session-running-icon");
    for (const indicator of [selectedIndicator, backgroundIndicator]) {
      await expect(indicator).toBeVisible();
      await expect(indicator).not.toHaveAccessibleName("");
      const highlight = indicator.getByTestId("sidebar-session-running-highlight");
      const track = highlight.locator("circle");
      await expect(track).toHaveAttribute("cx", "8");
      await expect(track).toHaveAttribute("cy", "8");
      await expect(track).toHaveAttribute("r", "6");
      await expect(highlight.locator(":scope > path")).toHaveAttribute("stroke", /^url\(#.+\)$/);
      await expect(highlight).toHaveCSS("transform-origin", "8px 8px");
      await expect(highlight).toHaveCSS("animation-name", "spin");
      await expect(highlight).toHaveCSS("animation-timing-function", "linear");
      await expect(highlight).toHaveCSS("animation-iteration-count", "infinite");
    }
    await expect(selected.locator(":scope > :first-child")).toHaveAttribute("data-testid", "sidebar-session-running-icon");
    await expect(background.locator(":scope > :first-child")).toHaveAttribute("data-testid", "sidebar-session-running-icon");
    const backgroundRotor = backgroundIndicator.getByTestId("sidebar-session-running-highlight");
    const initialRotation = await backgroundRotor.evaluate(element => getComputedStyle(element).transform);
    await expect.poll(() => backgroundRotor.evaluate(element => getComputedStyle(element).transform)).not.toBe(initialRotation);
    await page.getByTestId("workspace-sidebar").screenshot({ path: testInfo.outputPath(`running-sessions-${themeMode}.png`) });

    await setProjectRuntimeStatuses(page, "streaming", "streaming");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(selectedIndicator.getByTestId("sidebar-session-running-highlight")).toHaveCSS("animation-name", "none");
    await expect(backgroundRotor).toHaveCSS("animation-name", "none");
    await expect(backgroundRotor).toBeVisible();
    await page.emulateMedia({ reducedMotion: "no-preference" });

    await setProjectRuntimeStatuses(page, "streaming", "pending_review");
    await expect(backgroundIndicator).toHaveCount(0);
    await expect(background.locator(":scope > :first-child")).toContainText("Background Project Session");
    await expect(background.getByTitle("pending_review")).toBeVisible();
    await expect(background.locator(".sidebar-chat-icon")).toHaveCount(0);
    await expect(selectedIndicator.getByTestId("sidebar-session-running-highlight")).toHaveCSS("animation-name", "spin");

    await setProjectRuntimeStatuses(page, "idle", "pending_review");
    await expect(selectedIndicator).toHaveCount(0);
    await expect(selected.locator(".sidebar-chat-icon")).toBeVisible();
    await expect(selected.locator(".sidebar-session-title")).toHaveText("Project Session");
    await page.getByTestId("workspace-sidebar").screenshot({ path: testInfo.outputPath(`idle-and-pending-sessions-${themeMode}.png`) });
  });
}

test("sidebar font previews independently of chat and persists across reload", async ({ page }, info) => {
  await seedStaleSelectedWorkspace(page, "dark", "workspace-menu");
  await page.goto("/");
  const sidebar = page.getByTestId("workspace-sidebar");
  const project = sidebar.getByText("DataFiles", { exact: true });
  const title = sidebar.locator(".sidebar-session-title").first();
  await expect(title).toHaveCSS("font-size", "15px");
  await sidebar.getByRole("button", { name: "系统设置", exact: true }).click();
  await page.getByTestId("settings-tab-appearance").click();
  const slider = page.getByRole("slider", { name: "侧栏文字大小" });
  const chat = page.getByTestId("chat-font-size-slider");
  await expect(slider).toHaveValue("15");
  await chat.fill("16");
  await expect(title).toHaveCSS("font-size", "15px");
  await slider.fill("12");
  await expect(project).toHaveCSS("font-size", "12px");
  await slider.fill("20");
  await expect(page.getByTestId("sidebar-font-size-badge")).toHaveText("20 px");
  await expect(title).toHaveCSS("font-size", "20px");
  await expect(project).toHaveCSS("font-size", "20px");
  await expect(chat).toHaveValue("16");
  for (const list of ["sidebar-workspace-list", "sidebar-chat-list"]) {
    expect(await sidebar.getByTestId(list).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await page.getByTestId("settings-dialog").screenshot({ path: info.outputPath("sidebar-font-setting.png") });
  await page.reload();
  await expect(project).toHaveCSS("font-size", "20px");
  await expect(title).toHaveCSS("font-size", "20px");
});

test("project menu persists pins and confirms scoped removal and history clearing", async ({ page }) => {
  await seedStaleSelectedWorkspace(page, "dark", "workspace-menu");
  await page.goto("/");
  const rows = page.getByTestId("sidebar-workspace-row");
  const archive = rows.filter({ hasText: "Archive" });
  const dataFiles = rows.filter({ hasText: "DataFiles" });
  const dialog = page.getByTestId("workspace-action-confirmation");
  const openMenu = async (row: typeof archive) => {
    await row.getByRole("button", { name: "更多", exact: true }).click();
    return page.getByTestId("sidebar-workspace-menu");
  };

  await expect(rows.first()).toHaveText("DataFiles");
  await (await openMenu(archive)).getByRole("menuitem", { name: "置顶", exact: true }).click();
  await expect(rows.first()).toHaveText("Archive");
  await expect(archive.getByRole("img", { name: "已置顶" })).toBeVisible();
  await page.reload();
  await expect(rows.first()).toHaveText("Archive");
  await (await openMenu(archive)).getByRole("menuitem", { name: "取消置顶" }).click();
  await expect(rows.first()).toHaveText("DataFiles");

  await (await openMenu(dataFiles)).getByRole("menuitem", { name: "清空所有会话" }).click();
  await expect(dialog).toContainText("DataFiles");
  await expect(dialog.getByRole("button", { name: "取消" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("session-item-9101")).toBeVisible();
  await (await openMenu(dataFiles)).getByRole("menuitem", { name: "清空所有会话" }).click();
  await dialog.getByRole("button", { name: "确认清空" }).click();
  await expect(dialog).toBeHidden();
  await expect(dataFiles).toBeVisible();
  await expect(page.getByTestId("session-item-9101")).toHaveCount(0);
  await expect(page.getByTestId("session-item-9103")).toBeVisible();
  await expect(page.getByTestId("session-item-9201")).toHaveClass(/bg-\[#18181b\]/);
  expect(await page.evaluate(() => sessionStorage.getItem("sidebar-cleared:/tmp/e2e-sidebar-stale-selected"))).toBe("1");
  expect(await page.evaluate(() => sessionStorage.getItem("sidebar-cleared:/tmp/Archive"))).toBeNull();

  await (await openMenu(archive)).getByRole("menuitem", { name: "从工作区移除" }).click();
  await expect(dialog).toContainText("Archive");
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(archive).toBeVisible();
  await archive.getByRole("button", { name: "Archive", exact: true }).click();
  await expect(archive.getByTestId("sidebar-workspace-icon")).toHaveClass(/theme-text/);
  await (await openMenu(archive)).getByRole("menuitem", { name: "从工作区移除" }).click();
  await dialog.getByRole("button", { name: "确认移除" }).click();
  await expect(archive).toHaveCount(0);
  await expect(dataFiles.getByTestId("sidebar-workspace-icon")).toHaveClass(/theme-text/);
  await page.reload();
  await expect(dataFiles).toBeVisible();
  await expect(archive).toHaveCount(0);
  await page.getByTestId("sidebar-add-workspace").click();
  await expect(archive).toBeVisible();
  await expect(page.getByTestId("session-item-9103")).toBeVisible();
  await expect(page.getByTestId("session-item-9101")).toHaveCount(0);
});

test("global chat session remains highlighted during the workspace switch gap", async ({ page }) => {
  await seedStaleSelectedWorkspace(page, "dark", "global-switch-gap");
  await page.goto("/");

  const workspaceRow = page.getByTestId("sidebar-workspace-row").filter({ hasText: "DataFiles" }).first();
  const globalSessionRow = page.getByTestId("session-item-9201");
  const projectSessionRow = page.getByTestId("session-item-9101");

  await expect(globalSessionRow).toHaveClass(/bg-\[#18181b\]/);
  await expect(globalSessionRow.locator(".sidebar-chat-icon")).toBeVisible();
  await expect(globalSessionRow.locator(".sidebar-session-title")).toHaveText("Global Chat Session");
  await expect(workspaceRow.getByTestId("sidebar-workspace-icon")).not.toHaveClass(/theme-text/);

  const projectSessionRowClasses = (await projectSessionRow.getAttribute("class"))?.split(/\s+/) ?? [];
  expect(projectSessionRowClasses).not.toContain("bg-[#18181b]");
});

test("background global chat pending decision does not surface in the active project", async ({ page }) => {
  await seedStaleSelectedWorkspace(page, "dark", "project-with-background-global-pending");
  await page.goto("/");

  const workspaceRow = page.getByTestId("sidebar-workspace-row").filter({ hasText: "DataFiles" }).first();
  const globalSessionRow = page.getByTestId("session-item-9201");
  const projectSessionRow = page.getByTestId("session-item-9101");

  await expect(workspaceRow).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(workspaceRow.getByTestId("sidebar-workspace-icon")).toHaveClass(/theme-text/);
  await expect(projectSessionRow).toHaveClass(/bg-\[#18181b\]/);
  await expect(page.getByTestId("execution-capsule-pending-run-decision")).toHaveCount(0);
  await expect(page.getByTestId("execution-capsule-shell")).toHaveCount(0);

  const globalSessionRowClasses = (await globalSessionRow.getAttribute("class"))?.split(/\s+/) ?? [];
  expect(globalSessionRowClasses).not.toContain("bg-[#18181b]");
});

test("selects an existing global chat directly from a project", async ({ page }) => {
  await seedStaleSelectedWorkspace(page, "dark", "parallel-project-runs");
  await page.goto("/");

  const projectSession = page.getByTestId("session-item-9101");
  const globalSession = page.getByRole("region", { name: "聊天会话" }).getByTestId("session-item-9201");
  const selectedBackground = /(?:^|\s)bg-\[#18181b\](?:\s|$)/;
  await expect(projectSession).toHaveClass(selectedBackground);
  await globalSession.click();
  await expect(globalSession).toHaveClass(selectedBackground);
  await expect(projectSession).not.toHaveClass(selectedBackground);
  await expect(globalSession.locator(".sidebar-chat-icon")).toBeVisible();
  await expect(projectSession.locator(".sidebar-chat-icon")).toHaveCount(0);
  await projectSession.click();
  await expect(projectSession).toHaveClass(selectedBackground);
  await expect(globalSession).not.toHaveClass(selectedBackground);
  await expect(projectSession.locator(".sidebar-chat-icon")).toBeVisible();
  await expect(globalSession.locator(".sidebar-chat-icon")).toHaveCount(0);
});

test("creates and lists a global chat when the list is empty", async ({ page }) => {
  await seedStaleSelectedWorkspace(page, "dark", "empty-global");
  await page.goto("/");

  const sidebar = page.getByTestId("workspace-sidebar");
  const chatList = sidebar.getByRole("region", { name: "聊天会话" });
  await expect(chatList).toBeEmpty();
  await expect(sidebar.getByTestId("sidebar-chat-resizer")).toBeHidden();
  await sidebar.getByTitle("新建聊天").click();
  const newChat = chatList.locator(':scope > [data-testid^="session-item-"]');
  await expect(newChat).toContainText("新聊天");
  await expect(newChat).toHaveClass(/(?:^|\s)bg-\[#18181b\](?:\s|$)/);
});
