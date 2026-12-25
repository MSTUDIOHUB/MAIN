import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";

const INSTALLED_VERSION = "3.0.1";
const RELEASE_VERSION = "3.0.2";
const RELEASE_NOTES = fs.readFileSync(`docs/releases/Release_Notes_${RELEASE_VERSION}_ZH.md`, "utf8");
const RELEASES_URL = "https://github.com/MSTUDIOHUB/MAIN/releases";
const RELEASE_URL = `${RELEASES_URL}/tag/v${RELEASE_VERSION}`;
type Theme = "light" | "dark" | "black";

async function openDesktop(page: Page, themeMode: Theme, notes: string, hoursSinceCheck: number) {
  await page.addInitScript(({ notes, themeMode, installedVersion, releaseVersion, hoursSinceCheck }) => {
    localStorage.clear();
    localStorage.setItem("main:lastDesktopUpdateCheckAt", String(Date.now() - hoursSinceCheck * 3_600_000));
    localStorage.setItem("local-agent-ide", JSON.stringify({
      state: { config: { language: "zh", themeMode } },
      version: 0,
    }));
    const state = (window as any).__MAIN_UPDATE_E2E__ = { notes, checks: 0, opens: [] as string[], installs: 0 };
    let callbackId = 1;
    const internals = ((window as any).__TAURI_INTERNALS__ ??= {});
    (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener: () => {} };
    internals.metadata = { currentWindow: { label: "main" }, currentWebview: { label: "main" } };
    internals.transformCallback = () => callbackId++;
    internals.unregisterCallback = () => {};
    internals.invoke = async (command: string, args?: any) => {
      if (command === "plugin:event|listen") return callbackId++;
      if (command === "plugin:event|unlisten") return null;
      if (command === "plugin:app|version") return installedVersion;
      if (command === "plugin:updater|check") {
        state.checks++;
        return { rid: state.checks, currentVersion: installedVersion, version: releaseVersion, body: state.notes };
      }
      if (command.startsWith("plugin:updater|download") || command === "plugin:updater|install") { state.installs++; return null; }
      if (command === "plugin:opener|open_url") { state.opens.push(args.url); return null; }
      if (command === "get_system_memory") return { total_gb: 32, available_gb: 24 };
      if (command === "get_workspace_root") return "";
      if (command === "set_workspace_root" || command === "canonicalize_workspace_path") return String(args?.path || "");
      if ([
        "list_all_session_snapshots",
        "list_legacy_session_files",
        "list_project_sessions",
        "rebuild_project_sessions_index",
        "discover_personal_agent_skills",
        "glob_search",
      ].includes(command)) return [];
      if (command === "read_file") throw new Error("ENOENT");
      if (command === "get_git_status") return { isRepo: false, gitAvailable: true, clean: true };
      if (command === "main_update_status") return { status: "idle" };
      return null;
    };
  }, { notes, themeMode, installedVersion: INSTALLED_VERSION, releaseVersion: RELEASE_VERSION, hoursSinceCheck });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", themeMode);
}

async function openAbout(page: Page, themeMode: Theme, notes: string) {
  await openDesktop(page, themeMode, notes, 0);
  await page.getByTestId("workspace-sidebar").getByRole("button", { name: "系统设置" }).click();
  await page.getByTestId("settings-tab-about").click();
}

test("an eligible startup offers the new version and leaves installation to the user", async ({ page }) => {
  await openDesktop(page, "light", RELEASE_NOTES, 7);
  const button = page.getByTestId("sidebar-update-button");
  await expect(button).toBeVisible({ timeout: 12_000 });
  await expect(button).toHaveAttribute("title", `安装 MAIN ${RELEASE_VERSION}`);
  expect(await page.evaluate(() => (window as any).__MAIN_UPDATE_E2E__.checks)).toBe(1);
  expect(await page.evaluate(() => (window as any).__MAIN_UPDATE_E2E__.installs)).toBe(0);
});

for (const theme of ["light", "dark", "black"] as const) {
  test(`About renders the complete authored updater notes in ${theme} mode`, async ({ page }, testInfo) => {
    await openAbout(page, theme, RELEASE_NOTES);
    await page.getByTestId("settings-check-update").click();
    const notes = page.getByTestId("settings-release-notes");
    await expect(notes.locator('[data-markdown-heading-level="1"]')).toContainText(`MAIN ${RELEASE_VERSION} 发布说明`);
    await expect(notes).toContainText(`从 ${INSTALLED_VERSION} 升级`);
    await expect(notes.getByRole("link", { name: "最新正式版", exact: true })).toHaveAttribute("href", `${RELEASES_URL}/latest`);
    await expect(notes.getByRole("link", { name: `MAIN_${RELEASE_VERSION}_macOS_apple_silicon.zip` })).toHaveAttribute(
      "href",
      `${RELEASES_URL}/download/v${RELEASE_VERSION}/MAIN_${RELEASE_VERSION}_macOS_apple_silicon.zip`,
    );
    await expect(notes.getByRole("link", { name: `MAIN_${RELEASE_VERSION}_windows_x64.zip` })).toHaveAttribute(
      "href",
      `${RELEASES_URL}/download/v${RELEASE_VERSION}/MAIN_${RELEASE_VERSION}_windows_x64.zip`,
    );
    await expect(notes.getByRole("link", { name: "问题反馈", exact: true })).toHaveAttribute("href", "https://github.com/MSTUDIOHUB/MAIN/issues");
    await page.getByTestId("settings-release-notes-open").click();
    expect(await page.evaluate(() => (window as any).__MAIN_UPDATE_E2E__.opens)).toEqual([RELEASE_URL]);
    expect(await page.evaluate(() => (window as any).__MAIN_UPDATE_E2E__.checks)).toBe(1);
    await notes.screenshot({ path: testInfo.outputPath(`about-release-notes-${theme}.png`), animations: "disabled" });
    expect(await page.evaluate(() => (window as any).__MAIN_UPDATE_E2E__.installs)).toBe(0);
  });
}

test("an update with no notes keeps the matching version's release page available", async ({ page }) => {
  await openAbout(page, "dark", "");
  await page.getByTestId("settings-open-github-releases").click();
  await page.getByTestId("settings-check-update").click();
  await expect(page.getByTestId("settings-release-notes")).toContainText("此版本暂未提供更新说明");
  await page.getByTestId("settings-release-notes-open").click();
  expect(await page.evaluate(() => (window as any).__MAIN_UPDATE_E2E__.opens)).toEqual([RELEASES_URL, RELEASE_URL]);
});
