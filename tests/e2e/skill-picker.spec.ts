import { expect, test, type Page } from "@playwright/test";

const WORKSPACE_A = "/tmp/skill-picker-a";
const WORKSPACE_B = "/tmp/skill-picker-b";

async function seedPicker(page: Page, theme = "dark", empty = false) {
  await page.addInitScript(({ theme, empty, workspaceA, workspaceB }) => {
    localStorage.clear();
    const now = Date.now();
    const session = (id: number, title: string) => ({ id, title, active: true, messages: [], date: new Date(now).toISOString(), storageStatus: "temporary", recordingDisabled: true });
    const sessions = { [workspaceA]: [session(101, "Picker A chat")], [workspaceB]: [session(102, "Picker B chat")] };
    const personal = (name: string, platformSource = "codex") => ({
      entryPath: `/home/skills/${name}/SKILL.md`, basePath: `/home/skills/${name}`, platformSource, scope: "personal",
      content: `---\nname: ${name}\ndescription: External ${name} instructions.\n---\n${name} body`, openaiYaml: null, supportingFiles: [],
    });
    const docs = [personal("external-auto"), personal("external-manual", "claude"), personal("external-disabled"), personal("external-direct")];
    const panel = (id: string, name: string, manual = false, active = true) => ({ id, name, desc: `${name} release checklist`, content: `${name} exact instructions`, type: "instruction", active, allowImplicitInvocation: !manual });
    localStorage.setItem("local-agent-ide", JSON.stringify({ version: 2, state: {
      config: { language: "zh", themeMode: theme, sessionRecordingEnabled: false, activeProfile: "local", workflowMode: "chat", local: { provider: "LM Studio", endpoint: "http://127.0.0.1:1234/v1", model: "test-model", contextLimit: 16384, apiKey: "" } },
      skills: empty ? [] : [panel("alpha", "alpha-review"), panel("beta", "beta-review", true), panel("off", "inactive-review", false, false), panel("duplicate-a", "same-name"), panel("duplicate-b", "same-name", true)],
      externalSkillSelections: empty ? [] : [
        { entryPath: docs[0].entryPath, workspaceScope: null, mode: "auto" },
        { entryPath: docs[1].entryPath, workspaceScope: null, mode: "manual" },
        { entryPath: docs[2].entryPath, workspaceScope: null, mode: "disabled" },
        { entryPath: "/home/skills/workspace-a-only/SKILL.md", workspaceScope: workspaceA, mode: "auto" },
        { entryPath: "/home/skills/workspace-b-only/SKILL.md", workspaceScope: workspaceB, mode: "manual" },
      ],
      currentWorkspace: workspaceA, selectedWorkspace: workspaceA, currentSessionId: 101,
      workspaces: [{ path: workspaceA, name: "Picker A", addedAt: now }, { path: workspaceB, name: "Picker B", addedAt: now }],
      sessionsByWorkspace: sessions, activeSessionByWorkspace: { [workspaceA]: 101, [workspaceB]: 102 }, selectedMainModeKey: "main_mode",
    } }));
    const state = (window as any).__SKILL_PICKER_E2E__ = {
      discoveryCalls: [] as string[], pending: [] as Array<{ workspace: string; release: () => void }>, holdWorkspaceA: false, sends: 0,
    };
    let activeWorkspace = workspaceA;
    let callbackId = 1;
    const internals = ((window as any).__TAURI_INTERNALS__ ??= {});
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener: () => {} };
    internals.metadata = { currentWindow: { label: "main" }, currentWebview: { label: "main" } };
    internals.transformCallback = () => callbackId++;
    internals.unregisterCallback = () => {};
    internals.invoke = async (command: string, args?: any) => {
      if (command === "plugin:event|listen") return callbackId++;
      if (command === "plugin:event|unlisten") return null;
      if (command === "list_all_session_snapshots" || command === "list_legacy_session_files") return [];
      if (command === "plugin:dialog|open") return "/tmp/example-skill";
      if (command === "get_system_memory") return { total_gb: 32, available_gb: 24 };
      if (command === "get_workspace_root") return activeWorkspace;
      if (command === "canonicalize_workspace_path") return args.path;
      if (command === "set_workspace_root") { activeWorkspace = args.path; return activeWorkspace; }
      if (command === "list_project_sessions" || command === "rebuild_project_sessions_index") return sessions[args.workspace] || [];
      if (command === "load_project_session" || command === "load_project_session_meta") return sessions[args.workspace]?.find((item) => item.id === Number(args.sessionId)) || null;
      if (command === "save_project_session") return args.session;
      if (command === "discover_personal_agent_skills") {
        const workspace = String(args?.workspace || "");
        state.discoveryCalls.push(workspace);
        if (state.holdWorkspaceA && workspace === workspaceA) await new Promise<void>((release) => state.pending.push({ workspace, release }));
        return empty ? [] : [...docs, personal(workspace === workspaceB ? "workspace-b-only" : "workspace-a-only")];
      }
      if (command === "glob_search") return [];
      if (command === "list_directory") return [{ name: "review.ts", is_dir: false }];
      if (command === "knowledge_list_bases") return [{ id: "base", name: "评审规范", sourceCount: 1, indexStatus: "ready", indexRevision: "r1" }];
      if (command === "knowledge_list_sources") return [];
      if (command === "read_file") throw new Error("ENOENT");
      if (command === "get_git_status") return { isRepo: false, gitAvailable: true, clean: true };
      if (command === "main_update_status") return { status: "idle" };
      if (command === "proxy_request") {
        if (String(args.body || "").includes("Interpret MAIN's current user request.") || String(args.body || "").includes("[MAIN RUNTIME V2]")) state.sends++;
        return JSON.stringify({ output_text: "picker-test" });
      }
      return null;
    };
  }, { theme, empty, workspaceA: WORKSPACE_A, workspaceB: WORKSPACE_B });
  await page.goto("/");
  await expect(page.getByTestId("composer-textarea")).toBeVisible();
}

test("desktop + opens the shared actions and adds skills, files, sources and modes without editing the draft", async ({ page }) => {
  await seedPicker(page);
  const input = page.getByTestId("composer-textarea");
  const add = page.getByTitle("附加文件", { exact: true });
  const menu = page.getByTestId("composer-add-menu");
  const choose = async (name: string) => {
    await add.click();
    await menu.getByRole("button", { name, exact: true }).click();
  };
  await input.fill("保留原文");
  await add.click();
  await expect(menu.getByRole("button")).toHaveCount(5);
  if (process.env.MAIN_WEB_SCREENSHOTS) await page.screenshot({ path: process.env.MAIN_WEB_SCREENSHOTS + "/desktop-add.png" });
  await add.press("ArrowDown");
  await expect(menu.getByRole("button", { name: "添加附件" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await choose("选择技能");
  const search = page.getByRole("searchbox", { name: "搜索技能" });
  await expect(search).toBeFocused();
  await search.fill("external-man");
  await expect(page.getByTestId("skill-picker-menu").getByRole("option")).toHaveCount(1);
  await search.press("Enter");
  await expect(page.getByTestId("skill-selection-chip")).toHaveText("external-manual");
  await expect(input).toHaveValue("保留原文");
  await choose("引用项目文件");
  await page.getByRole("searchbox", { name: "搜索项目文件" }).fill("rev");
  await page.getByTestId("composer-shell").getByRole("button", { name: "review.ts" }).click();
  await expect(page.getByTestId("composer-shell")).toContainText("review.ts");
  await choose("引用知识库");
  await page.getByRole("searchbox", { name: "搜索知识库" }).fill("评审");
  await page.getByRole("checkbox", { name: "评审规范" }).check();
  await page.getByRole("button", { name: "添加所选 (1)" }).click();
  await expect(page.getByTestId("knowledge-selection-chips")).toContainText("评审规范");
  await choose("任务模式");
  await expect(menu.getByRole("button")).toHaveText(["自动", "对话", "计划", "执行"]);
  await menu.getByRole("button", { name: "计划" }).click();
  await expect(page.getByTestId("composer-mode-chip-plan")).toBeVisible();
  await expect(input).toHaveValue("保留原文");
  await choose("选择技能");
  await search.press("Escape");
  await expect(input).toHaveValue("保留原文");
  await expect(page.getByTestId("skill-selection-chip")).toHaveText("external-manual");
  expect(await page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.sends)).toBe(0);
});

test("dollar opens only admitted auto and manual Skills, filters locally, and supports keyboard selection", async ({ page }) => {
  await seedPicker(page);
  const input = page.getByTestId("composer-textarea");
  await input.fill("$");
  const menu = page.getByRole("listbox", { name: "MAIN 技能", exact: true });
  await expect(menu.getByRole("option")).toHaveCount(8);
  await expect(menu.getByText("beta-review", { exact: true })).toBeVisible();
  await expect(menu.getByText("external-manual", { exact: true })).toBeVisible();
  await expect(menu.getByText("external-direct", { exact: true })).toBeVisible();
  for (const name of ["inactive-review", "external-disabled"]) await expect(menu.getByText(name, { exact: true })).toHaveCount(0);
  const calls = await page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.discoveryCalls.length);
  await input.pressSequentially("review");
  await expect(menu.getByRole("option")).toHaveCount(2);
  expect(await page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.discoveryCalls.length)).toBe(calls);
  await expect(menu.getByRole("option").nth(0)).toHaveAttribute("aria-selected", "true");
  await input.press("ArrowDown");
  await expect(menu.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");
  await input.press("ArrowUp");
  await expect(menu.getByRole("option").nth(0)).toHaveAttribute("aria-selected", "true");
  await input.press("ArrowDown");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(page.getByTestId("skill-selection-chip")).toHaveText("beta-review");
  await expect(menu).toHaveCount(0);
  await input.fill("Use $external-man");
  await expect(menu.getByRole("option")).toHaveCount(1);
  await input.press("Tab");
  await expect(input).toHaveValue("Use");
  await expect(page.getByTestId("skill-selection-chip")).toHaveText(["beta-review", "external-manual"]);
  expect(await page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.sends)).toBe(0);
});

test("click selects an exact same-name Skill and Escape leaves the draft unchanged", async ({ page }) => {
  await seedPicker(page);
  const input = page.getByTestId("composer-textarea");
  await input.fill("Please use $same");
  const menu = page.getByTestId("skill-picker-menu");
  await expect(menu.getByRole("option")).toHaveCount(2);
  await menu.locator('[data-skill-id="panel:duplicate-b"]').click();
  await expect(input).toHaveValue("Please use");
  await expect(page.getByTestId("skill-selection-chip")).toHaveText("same-name");
  await input.fill("$alpha");
  await expect(menu).toBeVisible();
  await input.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(input).toHaveValue("$alpha");
  expect(await page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.sends)).toBe(0);
});

test("dollar selects a removable Skill tag without a toolbar button", async ({ page }) => {
  await seedPicker(page);
  const input = page.getByTestId("composer-textarea");
  await expect(page.getByTestId("composer-input-toolbar").getByRole("button", { name: "选择技能", exact: true })).toHaveCount(0);
  const picker = page.getByRole("listbox", { name: "MAIN 技能" });
  await input.fill("先检查发布清单 $beta");
  await expect(picker.getByRole("option")).toHaveCount(1);
  await input.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("先检查发布清单 $beta");

  await input.fill("先检查发布清单 $beta-review");
  await expect(picker.getByRole("option")).toHaveCount(1);
  await input.press("Enter");
  await expect(input).toHaveValue("先检查发布清单");
  const chip = page.getByTestId("skill-selection-chip");
  await expect(chip).toHaveText("beta-review");
  await input.press("Backspace");
  await expect(chip).toHaveText("beta-review");
  await chip.getByRole("button", { name: "移除技能 beta-review" }).click();
  await expect(chip).toHaveCount(0);
  await expect(input).toHaveValue("先检查发布清");
  await expect(input).toBeFocused();
  await expect(picker).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.sends)).toBe(0);
});

test("pending admission consumes only the Skill selected for that message", async ({ page }) => {
  await seedPicker(page);
  const store = await page.evaluateHandle(async () => (await import("/src/store/useAppStore.ts")).useAppStore);
  await store.evaluate((useAppStore) => {
    const fixture = (window as any).__SKILL_PICKER_E2E__;
    useAppStore.setState({ acceptWorkspaceInstruction: async ({ text }) => {
      fixture.admittedText = text;
      await new Promise<void>((release) => { fixture.releaseAdmission = release; });
      return { accepted: true, receipt: { receiptId: "choice-receipt", turnId: "choice-turn" }, queuePosition: 0, durability: "durable" };
    } } as any);
  });
  const input = page.getByTestId("composer-textarea");
  const chips = page.getByTestId("skill-selection-chip");
  await input.fill("first draft $beta");
  await page.getByRole("option", { name: /beta-review/ }).click();
  await page.getByTestId("composer-send-button").click();
  await expect.poll(() => page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.admittedText)).toMatch(/first draft\n\n\[\$beta-review\]\(main-skill:s:[a-f0-9]{8}\)/);
  await input.fill("second draft $alpha");
  await page.getByRole("option", { name: /alpha-review/ }).click();
  await expect(chips).toHaveText(["beta-review", "alpha-review"]);
  await page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.releaseAdmission());
  await expect(chips).toHaveText("alpha-review");
  await expect(input).toHaveValue("second draft");
  expect(await store.evaluate((useAppStore) => useAppStore.getState().input)).not.toContain("beta-review");
});

test("first workspace message consumes its Skill when admission creates a chat", async ({ page }) => {
  await seedPicker(page);
  const store = await page.evaluateHandle(async () => (await import("/src/store/useAppStore.ts")).useAppStore);
  await store.evaluate((useAppStore, workspace) => {
    const sessionEpoch = "first-skill-chat";
    useAppStore.setState({ currentSessionId: null, activeSessionByWorkspace: { [workspace]: null }, acceptWorkspaceInstruction: async ({ text }) => {
      const fixture = (window as any).__SKILL_PICKER_E2E__;
      fixture.admittedText = text;
      const session = { id: 153, title: "First Skill", active: true, messages: [], date: new Date().toISOString(), storageStatus: "temporary", planLifecycleEpoch: sessionEpoch };
      useAppStore.setState((state) => ({ currentSessionId: session.id, activeSessionByWorkspace: { [workspace]: session.id },
        sessionsByWorkspace: { ...state.sessionsByWorkspace, [workspace]: [session] } } as any));
      return { accepted: true, receipt: { receiptId: "choice-receipt", turnId: "choice-turn", sessionKey: `${workspace}:${session.id}`, sessionEpoch }, queuePosition: 0, durability: "durable" };
    } } as any);
  }, WORKSPACE_A);
  const input = page.getByTestId("composer-textarea");
  await input.fill("$beta");
  await page.getByRole("option", { name: /beta-review/ }).click();
  await expect(page.getByTestId("skill-selection-chip")).toHaveText("beta-review");
  await page.getByTestId("composer-send-button").click();
  await expect.poll(() => page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.admittedText)).toContain("[$beta-review]");
  await expect(page.getByTestId("skill-selection-chip")).toHaveCount(0);
  expect(await store.evaluate((useAppStore) => useAppStore.getState().input)).toBe("");
});

test("clicking a Skill cannot replace an active IME composition draft", async ({ page }) => {
  await seedPicker(page);
  const input = page.getByTestId("composer-textarea");
  await input.fill("$alpha");
  const option = page.getByTestId("skill-picker-menu").getByRole("option");
  await expect(option).toHaveCount(1);
  await input.dispatchEvent("compositionstart", { data: "审" });
  await option.click();
  await expect(input).toHaveValue("$alpha");
  await expect(page.getByTestId("skill-picker-menu")).toBeVisible();
  await input.dispatchEvent("compositionend", { data: "审" });
  await option.dispatchEvent("click");
  await expect(input).toHaveValue("$alpha");
  expect(await page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.sends)).toBe(0);
});

test("loading and an empty Skill result intercept Enter and late discovery cannot reopen a dismissed picker", async ({ page }) => {
  await seedPicker(page, "dark", true);
  await page.evaluate(() => { (window as any).__SKILL_PICKER_E2E__.holdWorkspaceA = true; });
  const input = page.getByTestId("composer-textarea");
  await input.fill("$");
  const menu = page.getByTestId("skill-picker-menu");
  await expect(menu.getByRole("status")).toContainText("正在加载");
  await input.press("Enter");
  await expect(input).toHaveValue("$");
  await expect.poll(() => page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.pending.length)).toBeGreaterThan(0);
  await input.press("Escape");
  await page.evaluate(() => {
    const state = (window as any).__SKILL_PICKER_E2E__;
    state.holdWorkspaceA = false;
    state.pending.splice(0).forEach((item: any) => item.release());
  });
  await expect(menu).toHaveCount(0);
  await input.fill("$none");
  await expect(menu.getByRole("status")).toContainText("没有匹配");
  await input.press("Enter");
  await expect(input).toHaveValue("$none");
  await expect(page.getByTestId("user-message-content")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.sends)).toBe(0);
});

test("workspace switching fences a late catalog before selecting a new workspace Skill", async ({ page }) => {
  await seedPicker(page);
  await page.evaluate(() => { (window as any).__SKILL_PICKER_E2E__.holdWorkspaceA = true; });
  const input = page.getByTestId("composer-textarea");
  await input.fill("$");
  await expect(page.getByTestId("skill-picker-menu").getByRole("status")).toContainText("正在加载");
  await expect.poll(() => page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.pending.length)).toBeGreaterThan(0);
  await page.getByTestId("sidebar-workspace-row").filter({ hasText: "Picker B" }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("local-agent-ide") || "{}").state.currentWorkspace)).toBe(WORKSPACE_B);
  await expect(page.getByTestId("skill-picker-menu")).toHaveCount(0);
  await input.fill("$workspace");
  const menu = page.getByTestId("skill-picker-menu");
  await expect(menu.getByText("workspace-b-only", { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const state = (window as any).__SKILL_PICKER_E2E__;
    state.holdWorkspaceA = false;
    state.pending.splice(0).forEach((item: any) => item.release());
  });
  await expect(menu.getByText("workspace-a-only", { exact: true })).toHaveCount(0);
  await menu.getByRole("option").click();
  await expect(input).toHaveValue("");
  await expect(page.getByTestId("skill-selection-chip")).toHaveText("workspace-b-only");
});

test("source settings fence an open picker and restore an admitted manual Skill when enabled again", async ({ page }) => {
  await seedPicker(page);
  const input = page.getByTestId("composer-textarea");
  const menu = page.getByTestId("skill-picker-menu");
  await input.fill("$external");
  await expect(menu.getByText("external-manual", { exact: true })).toBeVisible();
  await input.press("Escape");
  await page.evaluate(() => { (window as any).__SKILL_PICKER_E2E__.holdWorkspaceA = true; });
  await input.fill("$external-m");
  await expect(menu.getByRole("status")).toContainText("正在加载");
  await expect.poll(() => page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.pending.length)).toBeGreaterThan(0);
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    useAppStore.getState().setExternalSkillSource("claude", false);
  });
  await expect.poll(() => page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.pending.length)).toBeGreaterThan(1);
  await input.press("Enter");
  await expect(input).toHaveValue("$external-m");
  await page.evaluate(() => {
    const state = (window as any).__SKILL_PICKER_E2E__;
    state.holdWorkspaceA = false;
    state.pending.splice(0).forEach((item: any) => item.release());
  });
  await expect(menu.getByRole("status")).toContainText("没有匹配");
  await expect(menu.getByRole("option")).toHaveCount(0);
  await input.press("Enter");
  await expect(input).toHaveValue("$external-m");
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/store/useAppStore.ts");
    useAppStore.getState().setExternalSkillSource("claude", true);
  });
  await expect(menu.getByText("external-manual", { exact: true })).toBeVisible();
  await menu.getByRole("option").click();
  await expect(input).toHaveValue("");
  await expect(page.getByTestId("skill-selection-chip")).toHaveText("external-manual");
  expect(await page.evaluate(() => (window as any).__SKILL_PICKER_E2E__.sends)).toBe(0);
});

for (const theme of ["light", "dark", "black"] as const) {
  test(`Skill picker is readable in ${theme} mode`, async ({ page }, testInfo) => {
    await seedPicker(page, theme);
    await page.getByTestId("composer-textarea").fill("$");
    const menu = page.getByTestId("skill-picker-menu");
    await expect(menu.getByRole("option")).toHaveCount(8);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await menu.screenshot({ path: testInfo.outputPath(`skill-picker-${theme}.png`), animations: "disabled" });
    await page.getByTestId("composer-textarea").press("Escape");
    await page.getByTestId("composer-textarea").fill("先检查发布清单 $beta");
    await expect(menu.getByRole("option")).toHaveCount(1);
    await menu.getByRole("option").filter({ hasText: "beta-review" }).click();
    await expect(page.getByTestId("skill-selection-chip")).toHaveText("beta-review");
    await page.getByTestId("composer-input-shell").screenshot({ path: testInfo.outputPath(`selected-skill-${theme}.png`), animations: "disabled" });
    await page.getByTestId("composer-textarea").fill("先检查发布清单 $");
    await menu.getByRole("button", { name: "管理技能", exact: true }).click();
    const manager = page.getByRole("dialog", { name: "技能", exact: true });
    await expect(manager).toBeVisible();
    await expect(manager.getByRole("button", { name: "alpha-review", exact: true })).toBeVisible();
    await manager.screenshot({ path: testInfo.outputPath(`skill-manager-${theme}.png`), animations: "disabled" });
    await manager.getByRole("button", { name: "添加技能", exact: true }).click();
    await manager.getByRole("button", { name: "本地路径", exact: true }).click();
    const localPath = manager.getByTestId("skills-local-path");
    await expect(localPath).toBeFocused();
    await manager.getByRole("button", { name: "选择文件夹", exact: true }).click();
    await expect(localPath).toHaveValue("/tmp/example-skill");
    await manager.screenshot({ path: testInfo.outputPath(`skill-add-path-${theme}.png`), animations: "disabled" });
  });
}
