import { expect, test, type Page } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

const tabs = ["general", "appearance", "local", "cloud", "context", "unity", "mcp", "im", "remote", "data", "debug", "about"];
type Theme = "light" | "dark" | "black";

async function openSettings(page: Page, themeMode: Theme, language: "zh" | "en" = "zh") {
  await installCapsuleFixtureStartup(page);
  await page.goto("/");
  const sidebar = page.getByTestId("workspace-sidebar");
  await expect(sidebar).toBeVisible();
  await page.evaluate(async ({ themeMode, language }) => {
    const storeUrl = performance.getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
    const { useAppStore } = await import(storeUrl);
    useAppStore.getState().setConfig((config: object) => ({ ...config, themeMode, language }));
    const host = (window as any).__TAURI_INTERNALS__;
    const invoke = host.invoke;
    const remote = {
      enabled: false, relayUrl: "https://relay.example.test", connectionStatus: "disconnected", statusMessage: "",
      roomId: "test-room", roomEpoch: 1, minimizeToTray: true, keepAwake: false, credentialStorageMode: "keychain",
      push: { webPushEnabled: true, includeToolName: false, barkEnabled: false, ntfyEnabled: false },
      onlinePhoneIds: [] as string[], hasInviteCode: false, hasBarkUrl: false, hasNtfyUrl: false, hasNtfyToken: false,
      pairedPhones: [{ phoneId: "phone-a", name: "Studio Phone", platform: "iOS", pairedAt: Date.now(), revoked: false }],
    };
    host.invoke = async (command: string, args: any = {}) => {
      switch (command) {
        case "get_system_memory": return { total_gb: 32, available_gb: 24 };
        case "proxy_request": return JSON.stringify({ data: [{ id: "local-model" }] });
        case "read_debug_log": return { content: "", truncated: false };
        case "remote_control_read_audit_log": return [];
        case "remote_control_get_state": return structuredClone(remote);
        case "remote_control_update_config": {
          const { inviteCode, ...patch } = args.input;
          if (inviteCode === "invalid-code") throw new Error("Invite rejected");
          if (inviteCode) remote.hasInviteCode = true;
          Object.assign(remote, patch);
          remote.connectionStatus = remote.enabled ? "connected" : "disconnected";
          remote.onlinePhoneIds = remote.enabled ? remote.pairedPhones.map((phone) => phone.phoneId) : [];
          return structuredClone(remote);
        }
        case "remote_control_create_pairing": return {
          roomId: remote.roomId, expiresAt: Date.now() + 300_000, pairingUrl: "https://relay.example.test/#one-time-secret",
          svg: '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="480" viewBox="0 0 24 24"><path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3z"/></svg>',
        };
        case "remote_control_revoke_phone":
          remote.pairedPhones.forEach((phone) => {
            if (phone.phoneId === args.phoneId) phone.revoked = true;
          });
          remote.onlinePhoneIds = [];
          remote.roomEpoch++;
          return structuredClone(remote);
        default: return invoke(command, args);
      }
    };
  }, { themeMode, language });
  await expect(page.locator("html")).toHaveAttribute("data-theme", themeMode);
  await sidebar.getByRole("button", { name: language === "zh" ? "系统设置" : "Settings", exact: true }).click();
}

for (const [theme, language] of [["light", "zh"], ["dark", "zh"], ["black", "zh"], ["dark", "en"]] as const) {
  test(`settings pages share navigation, headings and fit in ${theme} (${language})`, async ({ page }, testInfo) => {
    if (language === "en") await page.setViewportSize({ width: 780, height: 680 });
    await openSettings(page, theme, language);
    const dialog = page.getByTestId("settings-dialog");
    const content = page.getByTestId("settings-content");
    const heading = content.getByRole("heading", { level: 3 });
    const titleStyle = () => heading.evaluate((node) => {
      const { fontSize, fontWeight } = getComputedStyle(node);
      return { fontSize, fontWeight, left: Math.round(node.getBoundingClientRect().left) };
    });
    const generalTitle = await titleStyle();
    for (const tab of tabs) {
      const button = dialog.getByTestId(`settings-tab-${tab}`);
      await button.click();
      await expect(button).toHaveAttribute("aria-current", "page");
      await expect(heading).toBeInViewport();
      expect(await titleStyle(), tab).toEqual(generalTitle);
      await expect(content).toHaveJSProperty("scrollTop", 0);
      await dialog.screenshot({ path: testInfo.outputPath(`${theme}-${language}-${tab}.png`), animations: "disabled" });
      expect(await content.evaluate((node) => node.scrollWidth - node.clientWidth), tab).toBeLessThanOrEqual(1);
      if (tab === "general") await content.evaluate((node) => node.scrollTo(0, node.scrollHeight));
    }
  });
}

test("guide and destructive action confirmations stay within the selected page", async ({ page }, testInfo) => {
  await openSettings(page, "light");
  await page.getByTestId("settings-tab-im").click();
  await page.getByRole("button", { name: "使用说明", exact: true }).click();
  const guide = page.getByRole("dialog", { name: "飞书远程控制使用说明" });
  await expect(guide).toBeInViewport({ ratio: 1 });
  await guide.screenshot({ path: testInfo.outputPath("light-zh-guide.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(guide).toHaveCount(0);
  await expect(page.getByTestId("settings-tab-im")).toHaveAttribute("aria-current", "page");
  await page.getByTestId("settings-tab-data").click();
  const content = page.getByTestId("settings-content");
  for (const action of ["清空聊天记录", "重置所有设置"]) {
    const trigger = content.getByRole("button", { name: action, exact: true });
    await trigger.click();
    await expect(content.getByRole("alert")).toBeInViewport();
    await content.getByRole("button", { name: "取消", exact: true }).click();
    await expect(content.getByRole("alert")).toHaveCount(0);
    await expect(trigger).toBeVisible();
  }
});

test("mobile remote switches, pairing, credentials and paired devices follow native results", async ({ page }, testInfo) => {
  await openSettings(page, "light");
  await page.getByTestId("settings-tab-remote").click();
  const panel = page.getByTestId("remote-control-settings");
  const toggle = panel.getByRole("switch", { name: "启用手机远程控制" });
  const generate = panel.getByRole("button", { name: "生成配对二维码" });
  await expect(panel.getByRole("switch")).toHaveCount(7);
  await expect(panel.locator('input[type="checkbox"]')).toHaveCount(0);
  await expect(toggle).toHaveClass(/main-toggle-switch/);
  await expect(generate).toBeDisabled();
  await toggle.press("Space");
  await expect(toggle).toBeChecked();
  await expect(panel.getByText("已加密连接", { exact: true })).toBeVisible();
  await generate.click();
  const qr = panel.getByRole("img", { name: "配对二维码" });
  await expect(qr).toBeVisible();
  await expect(panel).not.toContainText("one-time-secret");
  await page.getByTestId("settings-dialog").screenshot({ path: testInfo.outputPath("remote-pairing.png"), animations: "disabled" });
  await page.setViewportSize({ width: 540, height: 720 });
  await expect(page.getByTestId("settings-tab-remote")).toBeInViewport({ ratio: 1 });
  await qr.scrollIntoViewIfNeeded();
  await expect(qr).toBeInViewport({ ratio: 1 });
  expect(await panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await page.getByTestId("settings-dialog").screenshot({ path: testInfo.outputPath("remote-narrow.png"), animations: "disabled" });

  const invite = panel.getByLabel("邀请码");
  const update = panel.getByRole("button", { name: "更新", exact: true });
  await expect(invite).toHaveAttribute("type", "password");
  await invite.fill("invalid-code");
  await update.click();
  await expect(panel.getByText("Invite rejected")).toBeVisible();
  await invite.fill("fixture-invite-code");
  await update.click();
  await expect(invite).toHaveValue("");
  expect(await page.evaluate(() => JSON.stringify(localStorage).includes("fixture-invite-code"))).toBe(false);
  await panel.getByRole("switch", { name: "Bark" }).click();
  await expect(panel.getByRole("switch", { name: "Bark" })).toBeChecked();
  await expect(panel.getByRole("switch", { name: "Web Push" })).toBeChecked();
  await expect(panel.getByText("Studio Phone")).toBeVisible();
  await panel.getByRole("button", { name: "移除设备" }).click();
  await expect(panel.getByText("Studio Phone")).toHaveCount(0);
  await expect(panel.getByText("暂无已配对手机")).toBeVisible();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(qr).toHaveCount(0);
});
