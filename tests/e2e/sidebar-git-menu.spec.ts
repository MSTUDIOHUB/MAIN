import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 1280, height: 820 } });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const shouldSeedStorage = !window.sessionStorage.getItem("__MAIN_GIT_SIDEBAR_E2E_SEEDED__");
    if (shouldSeedStorage) {
      window.localStorage.clear();
      window.sessionStorage.setItem("__MAIN_GIT_SIDEBAR_E2E_SEEDED__", "1");
    }

    const gitWorkspace = "/tmp/e2e-sidebar-git";
    const plainWorkspace = "/tmp/e2e-sidebar-plain";
    const now = new Date("2026-05-04T08:00:00.000Z").toISOString();

    if (shouldSeedStorage) window.localStorage.setItem("local-agent-ide", JSON.stringify({
      state: {
        config: {
          language: "zh",
          workflowMode: "chat",
          sessionRecordingEnabled: false,
          themeMode: "dark",
          activeProfile: "cloud",
          cloud: {
            protocol: "openai",
            apiFormat: "chat_completions",
            provider: "OpenAI",
            endpoint: "https://api.openai.test/v1",
            model: "commit-model",
            apiKey: "test-key",
            customHeaders: "",
            disableResponseStorage: true,
            toolProtocol: "auto",
          },
        },
        currentWorkspace: gitWorkspace,
        selectedWorkspace: gitWorkspace,
        currentSessionId: 7001,
        workspaces: [
          { path: gitWorkspace, name: "E2E Git Workspace", addedAt: Date.now(), lastActiveAt: Date.now() },
          { path: plainWorkspace, name: "E2E Plain Workspace", addedAt: Date.now(), lastActiveAt: Date.now() },
        ],
        activeSessionByWorkspace: {
          [gitWorkspace]: 7001,
          [plainWorkspace]: 8001,
        },
        sessionsByWorkspace: {
          [gitWorkspace]: [
            { id: 7001, title: "Git Session One", date: now, active: true, storageStatus: "temporary", recordingDisabled: true, messages: [] },
            { id: 7002, title: "Git Session Two", date: now, active: false, storageStatus: "temporary", recordingDisabled: true, messages: [] },
          ],
          [plainWorkspace]: [
            { id: 8001, title: "Plain Session", date: now, active: true, storageStatus: "temporary", recordingDisabled: true, messages: [] },
          ],
          __MAIN_GLOBAL_CHAT__: [],
        },
        taskFlow: [],
        agentMessages: [],
        conversationTurns: [],
        selectedMainModeKey: "main_mode",
        showPlanPanel: false,
        showDiff: false,
        showTerminal: false,
        showFilePanel: false,
        rightPanelTab: "plan",
      },
      version: 0,
    }));

    let callbackId = 1;
    const callbacks = new Map<number, unknown>();
    const eventListeners = new Map<number, { event: string; handlerId: number }>();
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    let status = {
      isRepo: true,
      gitAvailable: true,
      repoRoot: gitWorkspace,
      branch: "main",
      upstream: "origin/main",
      ahead: 1,
      behind: 0,
      changedFiles: 5,
      insertions: 12,
      deletions: 3,
      untrackedFiles: 2,
      stagedFiles: 1,
      unstagedFiles: 2,
      conflictedFiles: 0,
      clean: false,
      hasOrigin: true,
      error: null,
    };
    let diffMode: "normal" | "empty" = "normal";
    let proxyMode: "success" | "fail" = "success";
    let plainIsRepo = false;

    (window as any).__GIT_SIDEBAR_TEST__ = {
      calls,
      getStatus: () => status,
      setDiffMode: (mode: "normal" | "empty") => { diffMode = mode; },
      setProxyMode: (mode: "success" | "fail") => { proxyMode = mode; },
      setPlainIsRepo: (value: boolean) => { plainIsRepo = value; },
    };

    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= {
      unregisterListener: () => {},
    };
    const internals = ((window as any).__TAURI_INTERNALS__ ??= {});
    internals.transformCallback = (callback: unknown) => {
      const id = callbackId++;
      callbacks.set(id, callback);
      return id;
    };
    internals.unregisterCallback = (id: number) => {
      callbacks.delete(Number(id));
    };
    internals.metadata ??= {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" },
    };
    internals.invoke = async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === "plugin:event|listen") {
        const handlerId = Number(args?.handler ?? callbackId++);
        eventListeners.set(handlerId, {
          event: String(args?.event ?? ""),
          handlerId,
        });
        return handlerId;
      }
      if (cmd === "plugin:event|unlisten") {
        eventListeners.delete(Number(args?.eventId ?? args?.handler));
        return null;
      }
      if (cmd === "list_all_session_snapshots" || cmd === "list_legacy_session_files") return [];
      if (cmd === "cleanup_legacy_image_studio_outputs") return { removedDirectories: 0 };
      if (cmd === "get_workspace_root") return gitWorkspace;
      if (cmd === "set_workspace_root" || cmd === "canonicalize_workspace_path") return String(args?.path ?? gitWorkspace);
      if (cmd === "get_system_memory") return { total_gb: 32, available_gb: 24 };
      if (cmd === "list_project_sessions" || cmd === "rebuild_project_sessions_index") return [];
      if (cmd === "save_project_session") return args?.session ?? {};
      if (cmd === "proxy_request") {
        if (proxyMode === "fail") throw new Error("model unavailable");
        return JSON.stringify({
          choices: [{
            message: {
              content: [
                "<commit_message>",
                "feat(sidebar): improve Git sidebar commit generation",
                "",
                "- Improve Git menu commit input and post-commit state handling",
                "- Summarize generated commit messages with stronger quality checks",
                "</commit_message>",
              ].join("\n"),
            },
          }],
        });
      }
      if (cmd === "get_git_status") {
        if (args?.workspace === gitWorkspace) {
          return { ...status, insertions: args?.includeStats ? status.insertions : 0, deletions: args?.includeStats ? status.deletions : 0 };
        }
        if (plainIsRepo) {
          return {
            isRepo: true,
            gitAvailable: true,
            repoRoot: plainWorkspace,
            branch: "main",
            upstream: null,
            ahead: 0,
            behind: 0,
            changedFiles: 0,
            insertions: 0,
            deletions: 0,
            untrackedFiles: 0,
            stagedFiles: 0,
            unstagedFiles: 0,
            conflictedFiles: 0,
            clean: true,
            hasOrigin: false,
            error: null,
          };
        }
        return {
              isRepo: false,
              gitAvailable: true,
              repoRoot: null,
              branch: null,
              upstream: null,
              ahead: 0,
              behind: 0,
              changedFiles: 0,
              insertions: 0,
              deletions: 0,
              untrackedFiles: 0,
              stagedFiles: 0,
              unstagedFiles: 0,
              conflictedFiles: 0,
              clean: true,
              hasOrigin: false,
              error: null,
            };
      }
      if (cmd === "get_git_file_list") {
        if (args?.filter === "added") return [{ path: "src/new.ts", status: "A" }, { path: "notes.md", status: "U" }];
        if (args?.filter === "deleted") return [{ path: "src/removed.ts", status: "D" }];
        return [{ path: "src/main.ts", status: "M" }, { path: "src/renamed.ts", status: "R" }];
      }
      if (cmd === "get_git_diff") {
        if (diffMode === "empty") return [];
        const path = String(args?.path || "");
        if (path === "src/main.ts") {
          return [{
            path: "src/main.ts",
            status: "M",
            old: "export const title = 'old';\n",
            new: "export const title = 'new';\n",
            existed: true,
            fullFile: true,
            binary: false,
          }];
        }
        if (args?.filter === "added") {
          return [{
            path: "src/new.ts",
            status: "A",
            old: "",
            new: "export const created = true;\n",
            existed: false,
            fullFile: true,
            binary: false,
          }];
        }
        return [
          {
            path: "src/components/Sidebar.tsx",
            status: "M",
            old: "export const title = 'old';\n",
            new: "export const title = 'new';\n",
            existed: true,
            fullFile: true,
            binary: false,
          },
          {
            path: "src/lib/gitCommitMessage.ts",
            status: "M",
            old: "export const oldMessage = true;\n",
            new: "export const newMessage = true;\n",
            existed: true,
            fullFile: true,
            binary: false,
          },
        ];
      }
      if (cmd === "git_commit_all") {
        status = { ...status, changedFiles: 0, insertions: 0, deletions: 0, untrackedFiles: 0, stagedFiles: 0, unstagedFiles: 0, clean: true };
        return status;
      }
      if (cmd === "git_push_current_branch") {
        status = { ...status, ahead: 0 };
        return status;
      }
      if (cmd === "git_create_branch") {
        status = { ...status, branch: String(args?.branch ?? "feature/sidebar-git"), upstream: null };
        return status;
      }
      return null;
    };
  });
});

test("sidebar Git menu replaces project counts and performs basic Git actions", async ({ page }) => {
  await page.goto("/");

  const gitRow = page.getByTestId("sidebar-workspace-row").filter({ hasText: "E2E Git Workspace" });
  await expect(gitRow).toBeVisible();
  await expect(gitRow.getByTestId("sidebar-git-button")).toHaveCount(0);
  const more = gitRow.getByTestId("sidebar-workspace-more");
  await more.click();
  await expect(page.getByTestId("workspace-new-session")).toBeFocused();
  await more.click();
  await expect(page.getByTestId("sidebar-workspace-menu")).toHaveCount(0);
  await more.click();
  await expect(page.getByTestId("sidebar-git-button")).toContainText("main");
  await expect(gitRow).not.toContainText(/\b2\b/);

  await page.getByTestId("sidebar-git-button").click();
  const menu = page.getByTestId("sidebar-git-menu");
  await expect(menu).toBeVisible();
  await expect(menu).toHaveAttribute("role", "dialog");
  await expect(menu).toContainText("main");
  await expect(menu).toContainText("+12");
  await expect(menu).toContainText("-3");
  await expect(menu).toContainText("未跟踪");
  await expect(menu).toContainText("E2E Git Workspace");
  await expect(menu).toHaveCSS("border-radius", "8px");
  await expect(menu).not.toHaveCSS("box-shadow", "none");
  await expect(menu.getByTestId("sidebar-git-summary-button")).toHaveCount(1);
  await expect(menu.getByText("已暂存")).toHaveCount(1);
  await expect(menu.getByText("未跟踪")).toHaveCount(1);

  const sidebarBox = await page.getByTestId("workspace-sidebar").boundingBox();
  const menuBox = await menu.boundingBox();
  expect(sidebarBox).not.toBeNull();
  expect(menuBox).not.toBeNull();
  expect(menuBox!.x).toBeGreaterThanOrEqual(sidebarBox!.x + sidebarBox!.width - 1);
  expect(menuBox!.y).toBeGreaterThanOrEqual(0);
  expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(820);

  await menu.getByTestId("sidebar-git-summary-button").click();
  await expect(page.getByTestId("diff-panel-title")).toContainText("Git 更改");
  await expect(page.getByTestId("diff-panel")).toContainText("src/components/Sidebar.tsx");

  await page.evaluate(() => (window as any).__GIT_SIDEBAR_TEST__.setDiffMode("empty"));
  await menu.getByTestId("sidebar-git-summary-button").click();
  await expect(menu).toContainText("当前选择没有可显示的 Diff。");
  await expect(menu).not.toContainText("当前选择没有可显示的 Diff。", { timeout: 8_000 });
  await page.evaluate(() => (window as any).__GIT_SIDEBAR_TEST__.setDiffMode("normal"));

  await menu.getByRole("button", { name: "提交" }).click();
  const expandedMenuBox = await menu.boundingBox();
  expect(expandedMenuBox).not.toBeNull();
  expect(expandedMenuBox!.y).toBeGreaterThanOrEqual(0);
  expect(expandedMenuBox!.y + expandedMenuBox!.height).toBeLessThanOrEqual(820);
  await menu.getByRole("button", { name: "AI 生成" }).click();
  await menu.getByRole("button", { name: "确认" }).click();
  await expect(menu).toContainText("已提交全部更改。 feat(sidebar): improve Git sidebar commit generation");
  await expect(menu).toContainText("Summarize generated commit messages");

  await menu.getByRole("button", { name: "推送" }).click();
  await expect(menu).toContainText("已推送当前分支。");

  await menu.getByRole("button", { name: "创建分支" }).click();
  await page.getByPlaceholder("new-branch-name").fill("feature/sidebar-git");
  await menu.getByRole("button", { name: "确认" }).click();
  await expect(menu).toContainText("feature/sidebar-git");

  const calls = await page.evaluate(() => (window as any).__GIT_SIDEBAR_TEST__.calls);
  expect(calls.some((call: any) => call.cmd === "proxy_request")).toBe(true);
  const commitCall = calls.find((call: any) => call.cmd === "git_commit_all");
  expect(commitCall?.args.message).toContain("feat(sidebar): improve Git sidebar commit generation");
  expect(commitCall?.args.message).toContain("Git menu commit input");
  expect(commitCall?.args.message).toContain("generated commit messages");
  expect(calls.some((call: any) => call.cmd === "git_push_current_branch")).toBe(true);
  expect(calls.some((call: any) => call.cmd === "git_create_branch" && call.args.branch === "feature/sidebar-git")).toBe(true);
});

test("sidebar Git icon stays transparent across themes and empty commit falls back locally", async ({ page }) => {
  await page.goto("/");

  for (const theme of ["dark", "light", "black"]) {
    await page.evaluate((themeMode) => {
      const raw = window.localStorage.getItem("local-agent-ide");
      const parsed = JSON.parse(raw || "{}");
      parsed.state.config.themeMode = themeMode;
      window.localStorage.setItem("local-agent-ide", JSON.stringify(parsed));
    }, theme);
    await page.reload();
    const button = page.getByTestId("sidebar-workspace-row").filter({ hasText: "E2E Git Workspace" }).getByTestId("sidebar-workspace-more");
    await expect(button).toBeVisible();
    await expect(button).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  }

  await page.evaluate(() => (window as any).__GIT_SIDEBAR_TEST__.setProxyMode("fail"));
  const gitButton = page.getByTestId("sidebar-workspace-row").filter({ hasText: "E2E Git Workspace" }).getByTestId("sidebar-workspace-more");
  await gitButton.click();
  await page.getByTestId("sidebar-git-button").click();
  const menu = page.getByTestId("sidebar-git-menu");
  await menu.getByRole("button", { name: "提交" }).click();
  await menu.getByRole("button", { name: "确认" }).click();
  await expect(menu).toContainText("模型暂不可用，已填充本地摘要");
  await menu.getByRole("button", { name: "确认" }).click();
  await expect(menu).toContainText("已提交全部更改。 更新 Sidebar、gitCommitMessage");

  const calls = await page.evaluate(() => (window as any).__GIT_SIDEBAR_TEST__.calls);
  const commitCall = calls.find((call: any) => call.cmd === "git_commit_all");
  expect(commitCall?.args.message).toContain("更新 Sidebar、gitCommitMessage");
  expect(commitCall?.args.message).not.toContain("更新 Git 提交体验");
  expect(commitCall?.args.message).not.toContain("src/");
  expect(commitCall?.args.message).not.toContain("`");

  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(gitButton).toBeFocused();
});

test("Git summary and expanded actions fit the current theme and viewport", async ({ page }, info) => {
  await page.goto("/");
  const trigger = page.getByTestId("sidebar-workspace-row").filter({ hasText: "E2E Git Workspace" }).getByTestId("sidebar-workspace-more");
  const menu = page.getByTestId("sidebar-git-menu");
  for (const themeMode of ["light", "dark", "black"]) {
    await page.evaluate(async mode => {
      const { useAppStore } = await import("/src/store/useAppStore.ts");
      useAppStore.getState().setConfig({ themeMode: mode });
    }, themeMode);
    await expect(page.locator("html")).toHaveAttribute("data-theme", themeMode);
    await page.setViewportSize({ width: 1120, height: 740 });
    await trigger.click();
    await page.getByTestId("sidebar-git-button").click();
    await expect(menu.getByTestId("sidebar-git-summary-button")).toContainText("+12");
    await menu.screenshot({ path: info.outputPath(`git-${themeMode}.png`), animations: "disabled" });
    await menu.getByRole("button", { name: "提交", exact: true }).click();
    await expect(menu.getByRole("textbox")).toBeFocused();
    await page.setViewportSize({ width: 740, height: 395 });
    await expect(menu).toBeInViewport({ ratio: 1 });
    await menu.getByRole("button", { name: "创建分支" }).scrollIntoViewIfNeeded();
    await expect(menu.getByRole("button", { name: "创建分支" })).toBeInViewport();
    for (const section of await menu.locator(".git-popover-body > section").all()) {
      expect(await section.evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
    }
    expect(await menu.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await menu.screenshot({ path: info.outputPath(`git-short-${themeMode}.png`), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  }
});

test("sidebar Git menu item appears dynamically when a plain workspace becomes a Git repo on window focus", async ({ page }) => {
  await page.goto("/");

  const plainRow = page.getByTestId("sidebar-workspace-row").filter({ hasText: "E2E Plain Workspace" });
  await expect(plainRow).toBeVisible();
  await plainRow.getByTestId("sidebar-workspace-more").click();
  await expect(page.getByTestId("sidebar-workspace-menu")).toBeVisible();
  await expect(page.getByTestId("sidebar-git-button")).toHaveCount(0);

  await page.evaluate(() => {
    (window as any).__GIT_SIDEBAR_TEST__.setPlainIsRepo(true);
    window.dispatchEvent(new Event("focus"));
  });

  await page.getByTestId("sidebar-git-button").click();
  await expect(page.getByTestId("sidebar-git-menu")).toContainText("E2E Plain Workspace");
});
