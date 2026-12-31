import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs/promises";
import path from "node:path";
import { invokeRuntimeToolBridge } from "./runtimeToolBridge";

const liveWorkspace = process.env.MAIN_TEST_MCP_SETTINGS_UNITY_WORKSPACE;
const workspace = liveWorkspace || "/tmp/main-mcp-settings-unity";
const otherWorkspace = "/tmp/main-mcp-settings-other";
const manualUrl = "http://127.0.0.1:8080/mcp";

interface CliUpdateFixture {
  currentVersion: string;
  latestVersion: string | null;
  applyError?: string;
  keepPreviousVersion?: boolean;
  packageManagerCommand?: string;
  managedDuringApply?: boolean;
}

async function openSettings(
  page: Page, theme: "dark" | "light" | "black", httpEnabled: boolean,
  activeWorkspace = workspace, officialError?: string, cliUpdate?: CliUpdateFixture,
) {
  const versionText = liveWorkspace && await fs.readFile(path.join(liveWorkspace, "ProjectSettings/ProjectVersion.txt"), "utf8");
  const editorVersion = versionText ? /^m_EditorVersion:\s*(\S+)/m.exec(versionText)?.[1] : "6000.6.5f1";
  expect(editorVersion).toMatch(/^6000\./);
  if (liveWorkspace) {
    await page.exposeFunction("discoverLiveUnityCli", (args: Record<string, unknown>) =>
      invokeRuntimeToolBridge(workspace, "unity_cli_catalog", args));
    await page.exposeFunction("discoverLiveUnityMcp", (args: Record<string, unknown>) =>
      invokeRuntimeToolBridge(workspace, "unity_official_mcp", args));
  }
  await page.addInitScript(({ workspace, editorVersion, manualUrl, live, officialError, cliUpdate }) => {
    localStorage.clear();
    const host = window as any;
    const calls: Array<{ command: string; workspace?: string; editorVersion?: string; url?: string; method?: string; args?: unknown }> = [];
    const executablePath = "/tmp/main-mcp-settings-cli/bin/unity";
    let currentVersion = cliUpdate?.currentVersion ?? "1.1.0";
    let latestVersion = cliUpdate ? cliUpdate.latestVersion : currentVersion;
    let packageManagerCommand = cliUpdate?.managedDuringApply ? undefined : cliUpdate?.packageManagerCommand;
    const cliStatus = () => ({
      executablePath, currentVersion, latestVersion, updateAvailable: latestVersion !== null && currentVersion !== latestVersion,
      packageManagerCommand,
    });
    host.mcpSettingsCalls = calls;
    host.setMcpSettingsLatestCliVersion = (version: string) => { latestVersion = version; };
    host.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    host.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: () => 1,
      unregisterCallback() {},
      invoke: async (command: string, args: any = {}) => {
        if (command === "plugin:event|listen") return 1;
        if (command === "fetch_and_install_github_skill_package") {
          calls.push({ command, args });
          if (host.holdSkills) await new Promise<void>(resolve => { host.releaseSkills = resolve; });
          if (host.skillsError) throw new Error(host.skillsError);
          const entryPoint = "skills/unity-cli/SKILL.md";
          return {
            packageId: "b".repeat(64), name: "skills", entryPoint, entryPoints: [entryPoint], files: [entryPoint],
            githubSource: { repository: host.returnedRepository || args.repoOrUrl, branch: args.branch },
          };
        }
        if (command === "unity_cli_check_update") {
          calls.push({ command });
          return cliStatus();
        }
        if (command === "unity_cli_apply_update") {
          calls.push({ command, args });
          if (cliUpdate?.applyError) throw new Error(cliUpdate.applyError);
          if (cliUpdate?.managedDuringApply) packageManagerCommand = cliUpdate.packageManagerCommand;
          if (latestVersion && !packageManagerCommand && !cliUpdate?.keepPreviousVersion) currentVersion = latestVersion;
          return cliStatus();
        }
        if (command === "inspect_workspace_engine_profile") {
          return args.workspace === workspace
            ? { kind: "unity", projectRoot: ".", descriptorPath: "ProjectSettings/ProjectVersion.txt", projectVersion: editorVersion, manualPresetId: "unity6" }
            : null;
        }
        if (command === "cancel_unity_editor_operation") {
          calls.push({ command });
          return;
        }
        if (command === "unity_cli_catalog") {
          calls.push({ command, workspace: args.workspace, editorVersion: args.editorVersion });
          if (host.catalogError) throw new Error(host.catalogError);
          if (host.holdScan) await new Promise(resolve => { host.resumeScan = resolve; });
          if (live) return host.discoverLiveUnityCli(args);
          return { editorPid: host.cliPid ?? 1234, editorVersion, commands: [
            { name: "console get", description: "Read entries" },
            { name: "test run", description: "Run tests" },
          ] };
        }
        if (command === "unity_official_mcp") {
          if (host.holdScan) await new Promise(resolve => { host.resumeScan = resolve; });
          calls.push({ command, workspace: args.workspace, editorVersion: args.editorVersion });
          if (officialError) throw new Error(officialError);
          if (cliUpdate && currentVersion === "1.0.0-beta.14") {
            throw new Error(`UNITY_OFFICIAL_MCP_CLI_TOO_OLD: ${currentVersion}`);
          }
          if (live) return host.discoverLiveUnityMcp(args);
          return { editorPid: 1234, tools: [{ name: "console", description: "Read Unity Console",
            inputSchema: { type: "object", properties: {} } }] };
        }
        if (command === "proxy_request_detailed" && args.url === manualUrl) {
          const rpc = JSON.parse(args.body);
          calls.push({ command, url: args.url, method: rpc.method });
          if (rpc.method === "notifications/initialized") return { ok: true, status: 202, body: "", headers: {} };
          const result = rpc.method === "initialize"
            ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture" } }
            : { tools: [{ name: "manual_ping", description: "Test manual server", inputSchema: { type: "object", properties: {} } }] };
          return { ok: true, status: 200, contentType: "application/json", headers: {},
            body: JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }) };
        }
        if (["list_project_sessions", "list_all_session_snapshots", "list_legacy_session_files"].includes(command)) return [];
        return null;
      },
    };
  }, { workspace, editorVersion, manualUrl, live: !!liveWorkspace, officialError, cliUpdate });
  await page.goto("/");
  await expect(page.getByRole("button", { name: /^(系统设置|Settings)$/ })).toBeVisible();
  await page.evaluate(async ({ activeWorkspace, theme, manualUrl, httpEnabled, workspace, otherWorkspace, projectName }) => {
    const storeUrl = performance.getEntriesByType("resource")
      .find(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
    const { useAppStore } = await import(storeUrl) as typeof import("/src/store/useAppStore.ts");
    (window as any).mcpSettingsStore = useAppStore;
    useAppStore.setState(state => ({
      currentWorkspace: activeWorkspace,
      currentSessionId: null,
      selectedWorkspace: activeWorkspace,
      workspaces: [
        { name: projectName, path: workspace, addedAt: 1, lastActiveAt: 1 },
        { name: "Other", path: otherWorkspace, addedAt: 2, lastActiveAt: 2 },
      ],
      config: { ...state.config, themeMode: theme, language: "zh", unityOfficialMcpEnabled: false },
      mcpServers: [{ name: "M", url: manualUrl, type: "http", enabled: httpEnabled }],
      mcpDiscoveredTools: [],
      mcpToolServerMap: {},
    }));
  }, { activeWorkspace, theme, manualUrl, httpEnabled, workspace, otherWorkspace, projectName: liveWorkspace ? path.basename(liveWorkspace) : "TestCli" });
  await page.getByRole("button", { name: "系统设置", exact: true }).click();
  return editorVersion;
}

async function openUnitySettings(...params: Parameters<typeof openSettings>) {
  const [page] = params;
  const editorVersion = await openSettings(...params);
  await page.getByTestId("settings-tab-unity").click();
  return {
    editorVersion,
    check: page.getByRole("button", { name: "检查 CLI 更新", exact: true }),
    editor: page.getByRole("button", { name: "检查 Editor 连接", exact: true }),
    cliStatus: page.getByTestId("unity-cli-scan-status"),
    mcp: page.getByRole("switch", { name: "Unity 官方 MCP", exact: true }),
    scan: page.getByRole("button", { name: "扫描 MCP 工具", exact: true }),
    workspaceSelect: page.getByRole("combobox", { name: "Unity 工程", exact: true }),
    officialStatus: page.getByTestId("unity-official-mcp-scan-status"),
  };
}

async function openMcpSettings(...params: Parameters<typeof openSettings>) {
  const [page] = params;
  await openSettings(...params);
  await page.getByTestId("settings-tab-mcp").click();
  return { scan: page.getByRole("button", { name: "扫描工具", exact: true }) };
}

async function calls(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as any).mcpSettingsCalls.map((call: { command: string }) => call.command));
}

for (const theme of ["light", "dark", "black"] as const) {
  test(`checks the selected Editor on demand with MCP off in ${theme}`, async ({ page }, testInfo) => {
    const { check, editor, cliStatus, mcp, scan, workspaceSelect } = await openUnitySettings(page, theme, false);
    await expect(mcp).not.toBeChecked();
    await expect(scan).toHaveCount(0);
    await expect(workspaceSelect).toHaveValue(workspace);
    expect(await calls(page)).toEqual([]);
    await check.click();
    await expect(page.getByTestId("unity-cli-update-status")).toContainText("1.1.0");
    await editor.click();
    await expect(cliStatus).toContainText(/Pipeline 已连接，发现 [1-9]\d* 条命令/);
    await page.getByText("查看 CLI 命令", { exact: true }).click();
    await page.getByRole("searchbox").fill("console get");
    await expect(page.getByText("console get", { exact: true })).toBeVisible();
    await expect(page.getByText("test run", { exact: true })).toHaveCount(0);
    await mcp.check();
    await expect(scan).toBeVisible();
    await expect(cliStatus).toContainText("Pipeline 已连接");
    await page.screenshot({ path: testInfo.outputPath(`unity-integration-${theme}.png`), animations: "disabled" });
    await mcp.uncheck();
    await expect(cliStatus).toContainText("Pipeline 已连接");
    expect(await calls(page)).toEqual(["unity_cli_check_update", "unity_cli_catalog"]);
    await workspaceSelect.selectOption(otherWorkspace);
    await expect(cliStatus).toHaveCount(0);
    await editor.click();
    await expect(cliStatus).toContainText("所选工作区未识别为 Unity 6 工程");
    expect(await calls(page)).toEqual(["unity_cli_check_update", "unity_cli_catalog"]);
  });
}

test("offers CLI checks without a registered workspace in English", async ({ page }) => {
  await page.setViewportSize({ width: 1120, height: 720 });
  await openSettings(page, "dark", false, "");
  await page.evaluate(() => {
    const store = (window as any).mcpSettingsStore;
    store.setState({ workspaces: [], config: { ...store.getState().config, language: "en" } });
  });
  await page.getByTestId("settings-tab-unity").click();
  await expect(page.getByRole("button", { name: "Check Editor connection" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Install official Unity Skills" })).toBeEnabled();
  await expect(page.getByText("Add a Unity 6 project folder", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Check for CLI updates" }).click();
  await expect(page.getByTestId("unity-cli-update-status")).toContainText("Unity CLI 1.1.0");
  await expect(page.getByRole("switch", { name: "Unity Official MCP" })).not.toBeChecked();
  expect(await calls(page)).toEqual(["unity_cli_check_update"]);
});

if (liveWorkspace) test("inspects the same running Editor over CLI and optional MCP with the native bridge", async ({ page }, testInfo) => {
  const { editor, editorVersion, mcp, scan, cliStatus, officialStatus } = await openUnitySettings(page, "dark", false);
  await expect(mcp).not.toBeChecked();
  await editor.click();
  await expect(cliStatus).toContainText(/Pipeline 已连接，发现 [1-9]\d* 条命令/, { timeout: 12_000 });
  const connection = (await cliStatus.innerText()).match(/Unity (\S+) · PID (\d+)/);
  expect(connection?.[1]).toBe(editorVersion);
  await page.getByText("查看 CLI 命令", { exact: true }).click();
  await page.getByRole("searchbox").fill("console get");
  await expect(page.getByText("console get", { exact: true })).toBeVisible();
  await page.getByText("查看 CLI 命令", { exact: true }).click();
  await mcp.check();
  await scan.click();
  await expect(officialStatus).toContainText(/连接成功，发现 [1-9]\d* 个工具/, { timeout: 12_000 });
  await expect(officialStatus).toContainText(connection![0]);
  await expect(cliStatus).toContainText(connection![0]);
  await page.getByText("查看 MCP 工具", { exact: true }).click();
  await expect(page.getByText("console", { exact: true })).toBeVisible();
  await page.getByText("查看 MCP 工具", { exact: true }).click();
  expect(await calls(page)).toEqual(["unity_cli_catalog", "unity_official_mcp"]);
  await page.screenshot({ path: testInfo.outputPath("unity-integration-live.png"), animations: "disabled" });
});

test("keeps CLI and optional MCP reports independent and discards an old Editor PID", async ({ page }) => {
  test.skip(!!liveWorkspace, "Requires controllable Editor PIDs");
  const { mcp, scan, editor, cliStatus, officialStatus } = await openUnitySettings(page, "dark", false);
  await editor.click();
  await mcp.check();
  await scan.click();
  await expect(cliStatus).toContainText("发现 2 条命令");
  await expect(officialStatus).toContainText("发现 1 个工具");
  await page.evaluate(() => { (window as any).cliPid = 2345; });
  await editor.click();
  await expect(cliStatus).toContainText("PID 2345");
  await expect(officialStatus).toHaveCount(0);
  expect(await calls(page)).toEqual(["unity_cli_catalog", "unity_official_mcp", "unity_cli_catalog"]);
});

test("drops stale command results on workspace change and cancels a disabled MCP scan", async ({ page }) => {
  test.skip(!!liveWorkspace, "Uses a delayed fixture");
  const { editor, mcp, scan, workspaceSelect, officialStatus, cliStatus } = await openUnitySettings(page, "black", false);
  await page.evaluate(() => { (window as any).holdScan = true; });
  await editor.click();
  await expect(editor).toBeDisabled();
  await expect.poll(() => calls(page)).toEqual(["unity_cli_catalog"]);
  await workspaceSelect.selectOption(otherWorkspace);
  await page.evaluate(() => { (window as any).resumeScan(); (window as any).resumeScan = null; });
  await expect(cliStatus).toHaveCount(0);
  await workspaceSelect.selectOption(workspace);
  await mcp.check();
  await scan.click();
  await page.waitForFunction(() => !!(window as any).resumeScan);
  await mcp.uncheck();
  await page.evaluate(() => (window as any).resumeScan());
  await mcp.check();
  await expect(officialStatus).toHaveCount(0);
  await expect(cliStatus).toHaveCount(0);
  expect((await calls(page)).filter(command => command === "cancel_unity_editor_operation")).toHaveLength(2);
});

test("installs verified official Unity Skills directly without a project or MCP", async ({ page }, testInfo) => {
  const { mcp } = await openUnitySettings(page, "dark", false, "");
  const status = page.getByTestId("unity-skills-status");
  const button = page.getByRole("button", { name: "安装 Unity 官方 Skills", exact: true });
  await page.evaluate(() => {
    const host = window as any;
    host.mcpSettingsStore.setState({ workspaces: [], skills: [] });
    host.holdSkills = true;
  });
  await button.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("unity-skills-install.png"), animations: "disabled" });
  await button.click();
  await expect(button).toBeDisabled();
  await expect(status).toContainText("正在下载并校验");
  await page.evaluate(() => (window as any).releaseSkills());
  await expect(status).toContainText("已安装");
  await expect(status).toContainText("允许按需匹配");
  await expect(button).toHaveCount(0);
  await expect(mcp).not.toBeChecked();
  await expect(page.getByRole("button", { name: "添加技能", exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).mcpSettingsCalls)).toEqual([{
    command: "fetch_and_install_github_skill_package", args: { repoOrUrl: "Unity-Technologies/skills", branch: "main" },
  }]);
  const skills = await page.evaluate(() => JSON.parse(localStorage.getItem("local-agent-ide")!).state.skills);
  expect(skills).toHaveLength(1);
  expect(skills[0]).toMatchObject({
    name: "Unity Skills", type: "package", active: true, allowImplicitInvocation: true,
    packageStorage: { kind: "global", packageId: "b".repeat(64) }, entryPoints: ["skills/unity-cli/SKILL.md"],
    githubSource: { repository: "Unity-Technologies/skills", branch: "main" },
  });
});

test("failed Unity downloads can retry and bind an existing ZIP without changing user policy", async ({ page }) => {
  await openUnitySettings(page, "dark", false);
  const button = page.getByRole("button", { name: "安装 Unity 官方 Skills" });
  const status = page.getByTestId("unity-skills-status");
  await page.evaluate(() => {
    const host = window as any;
    host.mcpSettingsStore.setState({ skills: [{
      type: "package", id: "existing", name: "Custom name", active: false, allowImplicitInvocation: false,
      desc: "", content: "", packageStorage: { kind: "global", packageId: "b".repeat(64) },
    }] });
    host.skillsError = "offline";
  });
  await button.click();
  await expect(status).toContainText("offline");
  await page.evaluate(() => { (window as any).skillsError = ""; (window as any).returnedRepository = "other/skills"; });
  await button.click();
  await expect(status).toContainText("SKILL_GITHUB_SOURCE_MISMATCH");
  await page.evaluate(() => { (window as any).returnedRepository = ""; });
  await button.click();
  await expect(status).toContainText("已停用");
  await expect(button).toHaveCount(0);
  const skills = await page.evaluate(() => (window as any).mcpSettingsStore.getState().skills);
  expect(skills).toHaveLength(1);
  expect(skills[0]).toMatchObject({ id: "existing", name: "Custom name", active: false, allowImplicitInvocation: false,
    githubSource: { repository: "Unity-Technologies/skills", branch: "main" } });
});

test("shows only registered official Skill package policy and opens Skills for management", async ({ page }) => {
  await openUnitySettings(page, "light", false);
  const status = page.getByTestId("unity-skills-status");
  await expect(status).toContainText("Unity-Technologies/skills @ main");
  await page.evaluate(() => {
    const store = (window as any).mcpSettingsStore;
    const source = { repository: "Unity-Technologies/skills", branch: "main" };
    const skill = { type: "package", name: "Unity", desc: "", content: "", packageStorage: { kind: "global", packageId: "b".repeat(64) } };
    store.setState({ skills: [
      { ...skill, id: "my-unity", name: "Unity local", active: true },
      { ...skill, id: "official-unity", githubSource: source, active: true, allowImplicitInvocation: false },
    ] });
  });
  await expect(status).toContainText("仅手动");
  await expect(page.getByRole("button", { name: "安装 Unity 官方 Skills" })).toHaveCount(0);
  await expect(status).not.toContainText("Unity local");
  await page.evaluate(() => (window as any).mcpSettingsStore.getState().toggleSkill("official-unity"));
  await expect(status).toContainText("已停用");
  await page.getByRole("button", { name: "打开技能中心" }).click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "添加技能" })).toBeVisible();
  expect(await calls(page)).toEqual([]);
});

test("identifies a missing project package without requiring MCP or installing it", async ({ page }) => {
  const { editor, cliStatus } = await openUnitySettings(page, "light", false);
  await page.evaluate(() => { (window as any).catalogError = "UNITY_CLI_PIPELINE_MISSING"; });
  await editor.click();
  await expect(cliStatus).toContainText("缺少 Unity Pipeline 包");
  await expect(page.getByTestId("unity-pipeline-install-command")).toHaveText(`unity pipeline install --project-path '${workspace}'`);
  expect(await calls(page)).toEqual(["unity_cli_catalog"]);
});

test("scans a selected Unity workspace without opening its session or enabling HTTP in Dark", async ({ page }) => {
  const { editorVersion, scan, officialStatus, workspaceSelect } = await openUnitySettings(page, "dark", false, "");
  await expect(workspaceSelect).toHaveValue("");
  await page.getByRole("switch", { name: "Unity 官方 MCP" }).check();
  await expect(scan).toBeDisabled();
  await workspaceSelect.selectOption(workspace);
  await expect(officialStatus).toHaveCount(0);
  await scan.click();
  await expect(officialStatus).toHaveText(/连接成功，发现 [1-9]\d* 个工具/);
  await page.getByText("查看 MCP 工具", { exact: true }).click();
  await expect(page.getByText("console", { exact: true })).toBeVisible();
  await expect(page.getByText("尚未配置 MCP 服务器", { exact: true })).toHaveCount(0);
  const evidence = await page.evaluate(() => {
    const host = window as any;
    const { currentWorkspace, currentSessionId, mcpDiscoveredTools } = host.mcpSettingsStore.getState();
    return { calls: host.mcpSettingsCalls, sharedTools: mcpDiscoveredTools, currentWorkspace, currentSessionId };
  });
  expect(evidence.calls.filter((call: { command: string }) => call.command !== "unity_cli_check_update"))
    .toEqual([{ command: "unity_official_mcp", workspace, editorVersion }]);
  expect(evidence.sharedTools).toEqual([]);
  expect(evidence.currentWorkspace).toBe("");
  expect(evidence.currentSessionId).toBeNull();
  await page.getByRole("switch", { name: "Unity 官方 MCP", exact: true }).uncheck();
  await expect(officialStatus).toHaveCount(0);
  await expect(page.getByText("console", { exact: true })).toHaveCount(0);
  await page.getByTestId("settings-tab-mcp").click();
  await page.getByRole("button", { name: "扫描工具", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "请先启用要扫描的 MCP 服务。" })).toBeVisible();
});

test("scans both official and manual servers and keeps their tools distinguishable in Light", async ({ page }) => {
  const { scan, officialStatus, mcp } = await openUnitySettings(page, "light", true);
  await mcp.check();
  await scan.click();
  await expect(officialStatus).toHaveText(/连接成功，发现 [1-9]\d* 个工具/);
  await page.getByTestId("settings-tab-mcp").click();
  await expect(page.getByRole("switch", { name: "Unity 官方 MCP" })).toHaveCount(0);
  await page.getByRole("button", { name: "扫描工具", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "从 1 个 HTTP MCP 服务器发现 1 个工具" })).toBeVisible();
  expect((await calls(page)).filter(name => name === "unity_official_mcp")).toHaveLength(1);
  await expect(page.getByText("manual_ping", { exact: true })).toBeAttached();
  const sharedTools = await page.evaluate(() => (window as any).mcpSettingsStore.getState()
    .mcpDiscoveredTools.map((tool: { name: string }) => tool.name));
  expect(sharedTools).toEqual(["manual_ping"]);
});

test("shows an official workspace prerequisite without masking HTTP discovery in Black", async ({ page }) => {
  const { scan, officialStatus, workspaceSelect, mcp } = await openUnitySettings(page, "black", true);
  await mcp.check();
  await workspaceSelect.selectOption(otherWorkspace);
  await scan.click();
  await expect(officialStatus).toHaveText("所选工作区未识别为 Unity 6 工程。请选择 Unity 6 工程目录。");
  await page.getByTestId("settings-tab-mcp").click();
  await expect(page.getByRole("switch", { name: "Unity 官方 MCP" })).toHaveCount(0);
  await page.getByRole("button", { name: "扫描工具", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "从 1 个 HTTP MCP 服务器发现 1 个工具" })).toBeVisible();
  const calls = await page.evaluate(() => (window as any).mcpSettingsCalls);
  expect(calls.some((call: { command: string }) => call.command === "unity_official_mcp")).toBe(false);
});

for (const [failure, message, theme] of [
  ["UNITY_OFFICIAL_MCP_CLI_TOO_OLD: 1.0.0-beta.14", "MAIN 找到的 Unity CLI 是 1.0.0-beta.14。官方 MCP 需要 1.0 正式版或更新版本。", "dark"],
  ["UNITY_OFFICIAL_MCP_EDITOR_UNAVAILABLE", "找不到所选工作区的 Editor。请在 Unity 中打开该项目后重新扫描。", "dark"],
  ["UNITY_OFFICIAL_MCP_EDITOR_STARTING", "所选项目的 Editor 正在启动或加载 Unity Pipeline。等待 Unity 完成导入和编译后重新扫描。", "black"],
  ["UNITY_OFFICIAL_MCP_PIPELINE_UNAVAILABLE", "无法连接所选项目的 Unity Pipeline 服务。请在 Project Settings → Pipeline → Editor 检查服务后重新扫描。", "dark"],
  ["UNITY_OFFICIAL_MCP_PIPELINE_MISSING", "所选项目缺少 Unity Pipeline 包。在终端运行以下命令，等待 Unity 完成导入和编译后重新扫描。", "light"],
] as const) {
  test(`reports the exact official MCP scan failure ${failure}`, async ({ page }) => {
    const { scan, officialStatus, workspaceSelect, mcp } = await openUnitySettings(page, theme, false, workspace, failure);
    await mcp.check();
    await scan.click();
    await expect(officialStatus).toHaveText(message);
    const installCommand = page.getByTestId("unity-pipeline-install-command");
    if (failure === "UNITY_OFFICIAL_MCP_PIPELINE_MISSING") {
      await expect(installCommand).toHaveText(`unity pipeline install --project-path '${workspace}'`);
      await workspaceSelect.selectOption(otherWorkspace);
    }
    await expect(installCommand).toHaveCount(0);
  });
}

test("updates Unity CLI on request without a new connection or MCP scan", async ({ page }) => {
  const { check, officialStatus, workspaceSelect } = await openUnitySettings(page, "dark", false, otherWorkspace, undefined, {
    currentVersion: "1.0.0-beta.14", latestVersion: "1.1.0",
  });
  await check.click();
  const updateStatus = page.getByTestId("unity-cli-update-status");
  await expect(updateStatus).toHaveText("Unity CLI 1.0.0-beta.14 可更新至 1.1.0。");
  const callsBeforeUpdate = await page.evaluate(() => (window as any).mcpSettingsCalls.map((call: { command: string }) => call.command));
  expect(callsBeforeUpdate).toEqual(["unity_cli_check_update"]);
  await workspaceSelect.selectOption(workspace);
  await page.getByRole("button", { name: "更新 Unity CLI", exact: true }).click();
  await expect(updateStatus).toHaveText("Unity CLI 已更新至 1.1.0。");
  await expect(officialStatus).toHaveCount(0);
  const evidence = await page.evaluate(() => ({
    calls: (window as any).mcpSettingsCalls,
    activeWorkspace: (window as any).mcpSettingsStore.getState().currentWorkspace,
  }));
  expect(evidence.activeWorkspace).toBe(otherWorkspace);
  expect(evidence.calls.filter((call: { command: string }) => call.command !== "unity_cli_check_update")).toEqual([
    {
      command: "unity_cli_apply_update",
      args: { expectedPath: "/tmp/main-mcp-settings-cli/bin/unity", expectedVersion: "1.0.0-beta.14", targetVersion: "1.1.0" },
    },
  ]);
});

for (const [fixture, diagnostic] of [
  [{ applyError: "fixture network failure" }, "fixture network failure"],
  [{ keepPreviousVersion: true }, "UNITY_CLI_UPDATE_UNVERIFIED"],
] as const) test(`reports a failed CLI update (${diagnostic}) without rescanning or claiming success`, async ({ page }) => {
  const { scan, officialStatus, check, mcp } = await openUnitySettings(page, "light", false, workspace, undefined, {
    currentVersion: "1.0.0-beta.14", latestVersion: "1.1.0", ...fixture,
  });
  await check.click();
  const updateStatus = page.getByTestId("unity-cli-update-status");
  await expect(updateStatus).toHaveText("Unity CLI 1.0.0-beta.14 可更新至 1.1.0。");
  await mcp.check();
  await scan.click();
  await expect(officialStatus).toHaveText("MAIN 找到的 Unity CLI 是 1.0.0-beta.14。官方 MCP 需要 1.0 正式版或更新版本。");
  const updateButton = page.getByRole("button", { name: "更新 Unity CLI", exact: true });
  await updateButton.click();
  await expect(updateStatus).toHaveText(`Unity CLI 更新失败（${diagnostic}）。`);
  await expect(updateButton).toBeEnabled();
  await expect(officialStatus).toContainText("1.0.0-beta.14");
  const calls = await page.evaluate(() => (window as any).mcpSettingsCalls.map((call: { command: string }) => call.command));
  expect(calls.filter((command: string) => command !== "unity_cli_check_update"))
    .toEqual(["unity_official_mcp", "unity_cli_apply_update"]);
});

test("a manual CLI check finds newer releases even when the installed CLI supports MCP", async ({ page }) => {
  const { check } = await openUnitySettings(page, "dark", false, "", undefined, {
    currentVersion: "1.1.0", latestVersion: "1.1.0",
  });
  await check.click();
  const updateStatus = page.getByTestId("unity-cli-update-status");
  const updateButton = page.getByRole("button", { name: "更新 Unity CLI", exact: true });
  await expect(updateStatus).toContainText("1.1.0");
  await expect(updateButton).toHaveCount(0);
  await page.evaluate(() => (window as any).setMcpSettingsLatestCliVersion("1.2.0"));
  await page.getByRole("button", { name: "检查 CLI 更新", exact: true }).click();
  await expect(updateStatus).toHaveText("Unity CLI 1.1.0 可更新至 1.2.0。");
  await expect(updateButton).toBeVisible();
  const calls = await page.evaluate(() => (window as any).mcpSettingsCalls.map((call: { command: string }) => call.command));
  expect(calls).toEqual(["unity_cli_check_update", "unity_cli_check_update"]);
});

for (const managedDuringApply of [false, true]) test(`shows the package manager command when Unity CLI ownership is detected during ${managedDuringApply ? "apply" : "check"}`, async ({ page }) => {
  const { officialStatus, check } = await openUnitySettings(page, "black", false, workspace, undefined, {
    currentVersion: "1.1.0", latestVersion: "1.2.0", packageManagerCommand: "brew upgrade unity-cli",
    managedDuringApply,
  });
  const updateButton = page.getByRole("button", { name: "更新 Unity CLI", exact: true });
  await check.click();
  if (managedDuringApply) await updateButton.click();
  await expect(page.getByText(/brew upgrade unity-cli/)).toBeVisible();
  await expect(updateButton).toHaveCount(0);
  await expect(page.getByTestId("unity-cli-update-status")).toHaveText("Unity CLI 1.1.0 可更新至 1.2.0。");
  await expect(officialStatus).toHaveCount(0);
  const calls = await page.evaluate(() => (window as any).mcpSettingsCalls.map((call: { command: string }) => call.command));
  expect(calls).toEqual(managedDuringApply ? ["unity_cli_check_update", "unity_cli_apply_update"] : ["unity_cli_check_update"]);
});

test("keeps official MCP scanning available when the latest CLI version is unavailable", async ({ page }) => {
  const { scan, officialStatus, check, mcp } = await openUnitySettings(page, "black", false, workspace, undefined, {
    currentVersion: "1.1.0", latestVersion: null,
  });
  await check.click();
  await mcp.check();
  await expect(page.getByTestId("unity-cli-update-status"))
    .toHaveText("当前 Unity CLI 版本为 1.1.0。暂时无法查询最新版本。");
  await expect(page.getByRole("button", { name: "更新 Unity CLI", exact: true })).toHaveCount(0);
  await scan.click();
  await expect(officialStatus).toHaveText(/连接成功，发现 [1-9]\d* 个工具/);
});

test("opens the add HTTP MCP dialog from the toolbar and submits with Enter in Dark", async ({ page }, testInfo) => {
  const { scan } = await openMcpSettings(page, "dark", false);
  const trigger = page.getByRole("button", { name: "添加 HTTP MCP 服务器", exact: true });
  const dialog = page.getByRole("dialog", { name: "添加 HTTP MCP 服务器", exact: true });
  const name = dialog.getByRole("textbox", { name: "服务器名称", exact: true });
  const address = dialog.getByRole("textbox", { name: "服务器地址", exact: true });
  const configured = { name: "Fixture Added MCP", url: "http://127.0.0.1:8280/mcp", type: "http", enabled: true };
  await expect(trigger).toBeVisible();
  await expect(page.getByRole("textbox", { name: "服务器名称", exact: true })).toHaveCount(0);
  const scanBox = (await scan.boundingBox())!;
  const triggerBox = (await trigger.boundingBox())!;
  expect(triggerBox.x).toBeGreaterThanOrEqual(scanBox.x + scanBox.width);
  expect(Math.abs((scanBox.y + scanBox.height / 2) - (triggerBox.y + triggerBox.height / 2))).toBeLessThan(5);

  await trigger.press("Enter");
  await expect(dialog).toBeVisible();
  await expect(name).toBeFocused();
  await name.fill(configured.name);
  await address.fill(configured.url);
  await page.screenshot({ path: testInfo.outputPath("http-mcp-add-dark.png") });
  await address.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(configured.name, { exact: true })).toBeVisible();
  const servers = await page.evaluate(() => (window as any).mcpSettingsStore.getState().mcpServers);
  expect(servers).toContainEqual(configured);
});

for (const theme of ["light", "black"] as const) {
  test(`dismisses the HTTP MCP add dialog and restores Escape focus in ${theme}`, async ({ page }, testInfo) => {
    await openMcpSettings(page, theme, false);
    const trigger = page.getByRole("button", { name: "添加 HTTP MCP 服务器", exact: true });
    const dialog = page.getByRole("dialog", { name: "添加 HTTP MCP 服务器", exact: true });
    const name = dialog.getByRole("textbox", { name: "服务器名称", exact: true });
    await expect(dialog).toHaveCount(0);
    await trigger.click();
    await expect(name).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath(`http-mcp-add-${theme}.png`) });
    await name.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();

    await trigger.click();
    await expect(dialog).toBeVisible();
    await page.getByRole("heading", { name: "MCP 服务器", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  });
}
