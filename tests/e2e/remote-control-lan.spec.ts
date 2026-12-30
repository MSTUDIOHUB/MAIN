import { expect, test, type Page } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

const relayUrl = "https://studio.example.test";
const fingerprint = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0").toUpperCase()).join(":");

async function setup(page: Page, themeMode: "dark" | "light" | "black", language: "en" | "zh" = "zh") {
  await installCapsuleFixtureStartup(page);
  await page.goto("/");
  const sidebar = page.getByTestId("workspace-sidebar");
  await expect(sidebar).toBeAttached();
  if (await sidebar.isHidden()) await page.getByTestId("expand-sidebar").click();
  await expect(sidebar).toBeVisible();
  await page.evaluate(async ({ language, themeMode, relayUrl, fingerprint }) => {
    const url = performance.getEntriesByType("resource")
      .find(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
    const { useAppStore } = await import(url);
    useAppStore.getState().setConfig((config: object) => ({ ...config, language, themeMode }));
    const host = (window as any).__TAURI_INTERNALS__;
    const previous = host.invoke;
    const config = {
      enabled: false, relayUrl, roomId: "room", connectionStatus: "disabled", pairingRegistered: false,
      pairedPhones: [] as any[], onlinePhoneIds: [] as string[], push: { webPushEnabled: true, barkEnabled: true },
      lan: null as { origin: string; fingerprint: string } | null,
    };
    const callbacks = new Map<number, (event: object) => void>();
    host.transformCallback = (fn: (event: object) => void) => { callbacks.set(callbacks.size + 1, fn); return callbacks.size; };
    host.lanCalls = [];
    host.addresses = ["192.168.1.9", "10.0.0.3"];
    host.invoke = async (cmd: string, args: any = {}) => {
      if (cmd === "plugin:event|listen" && args.event === "remote-control-status") {
        host.emitRemote = (patch: object) => {
          Object.assign(config, patch);
          callbacks.get(args.handler)?.({ payload: structuredClone(config) });
        };
        return args.handler;
      }
      if (cmd === "remote_control_read_audit_log") return [];
      if (cmd === "remote_control_get_state") return structuredClone(config);
      if (cmd.startsWith("remote_control_")) host.lanCalls.push([cmd.slice("remote_control_".length), args]);
      switch (cmd) {
        case "remote_control_lan_addresses": return [...host.addresses];
        case "remote_control_lan_start": {
          if (host.startError) throw new Error(host.startError);
          const origin = "https://" + args.ip + ":17321";
          host.emitRemote({ enabled: true, connectionStatus: "connected", relayUrl: origin, lan: { origin, fingerprint } });
          return structuredClone(config);
        }
        case "remote_control_lan_stop":
          if (host.stopError) throw new Error(host.stopError);
          host.emitRemote({ enabled: false, connectionStatus: "disabled", relayUrl, lan: null, pairingRegistered: false, onlinePhoneIds: [] });
          return structuredClone(config);
        case "remote_control_create_pairing":
          if (!config.enabled) throw new Error("disconnected");
          host.emitRemote({ pairingRegistered: true });
          return { roomId: config.roomId, expiresAt: Date.now() + 300_000, pairingUrl: config.relayUrl + "/#one-time-secret",
            svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3z"/></svg>' };
        case "remote_control_revoke_phone":
          config.pairedPhones.find(phone => phone.phoneId === args.phoneId).revoked = true;
          host.emitRemote({ onlinePhoneIds: [], pairedPhones: config.pairedPhones.map(phone => ({ ...phone, revocationConfirmed: true })) });
          return structuredClone(config);
        case "remote_control_update_config":
          host.emitRemote({ ...args.input, connectionStatus: (args.input.enabled ?? config.enabled) ? "connected" : "disabled" });
          return structuredClone(config);
        default: return previous(cmd, args);
      }
    };
  }, { language, themeMode, relayUrl, fingerprint });
  await expect(page.locator("html")).toHaveAttribute("data-theme", themeMode);
  await sidebar.getByRole("button", { name: language === "zh" ? "系统设置" : "Settings", exact: true }).click();
  await page.getByTestId("settings-tab-remote").click();
  const panel = page.getByTestId("remote-control-settings");
  return {
    panel,
    cloud: panel.getByRole("button", { name: /^(云中继|Cloud relay)$/ }),
    lan: panel.getByRole("button", { name: /^(局域网直连|Direct LAN)$/ }),
    start: panel.getByRole("button", { name: /开启直连并生成二维码|Start LAN & generate/ }),
    toggle: panel.getByRole("switch", { name: /启用手机远程控制|Enable mobile remote control/ }),
    address: panel.getByRole("combobox", { name: /本机局域网地址|LAN address/ }),
    qr: panel.getByRole("img", { name: /配对二维码|Pairing QR code/ }),
    calls: () => page.evaluate(() => (window as any).__TAURI_INTERNALS__.lanCalls),
    change: (patch: object) => page.evaluate(patch => { Object.assign((window as any).__TAURI_INTERNALS__, patch); }, patch),
  };
}

for (const [theme, language, width] of [["light", "zh", 1440], ["dark", "en", 800], ["black", "zh", 560]] as const) {
  test(`LAN pairing, certificate verification and return to cloud in ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width > 900 ? 960 : 760 });
    const { panel, cloud, lan, address, start, qr, toggle, calls } = await setup(page, theme, language);
    await expect(cloud).toHaveAttribute("aria-pressed", "true");
    expect(await calls()).toEqual([]);
    await lan.click();
    await expect(panel.getByRole("textbox")).toHaveCount(0);
    await expect(panel).toContainText(/可信的 Wi-Fi|trusted Wi-Fi/);
    await expect(panel).toContainText(/重启 MAIN|restarting MAIN/);
    await expect(start).toBeDisabled();
    await address.selectOption("10.0.0.3");
    await start.click();
    await expect(qr).toBeVisible();
    expect(await calls()).toEqual([["lan_addresses", {}], ["lan_start", { ip: "10.0.0.3" }], ["create_pairing", {}]]);
    await expect(toggle).toBeChecked();
    await expect(cloud).toBeDisabled();
    await expect(lan).toHaveAttribute("aria-pressed", "true");
    await expect(panel).toContainText("https://10.0.0.3:17321");
    await expect(panel).toContainText(fingerprint);
    await expect(panel).toContainText(/无法核对或信任|cannot verify or trust/);
    await expect(panel).toContainText(/全部项目和聊天|all MAIN projects and chats/);
    await expect(panel).not.toContainText(/one-time-secret|iOS 16.4|邀请码|Invite code/);
    const dialog = page.getByTestId("settings-dialog");
    await dialog.screenshot({ path: info.outputPath("lan-certificate.png"), animations: "disabled" });
    await qr.scrollIntoViewIfNeeded();
    await expect(qr).toBeInViewport({ ratio: 1 });
    expect(await panel.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await dialog.screenshot({ path: info.outputPath("lan-qr.png"), animations: "disabled" });
    await toggle.click();
    await expect(qr).toHaveCount(0);
    await expect(panel).not.toContainText(fingerprint);
    await cloud.click();
    await expect(panel.getByLabel(/中继服务器地址|Relay URL/)).toHaveValue(relayUrl);
    expect((await calls()).filter(([cmd]: string[]) => cmd !== "lan_addresses").at(-1)).toEqual(["lan_stop", {}]);
    expect((await calls()).some(([cmd]: string[]) => cmd === "update_config" || cmd === "probe_relay")).toBe(false);
  });
}

test("LAN address refresh, startup and stop errors keep host state and pairing authoritative", async ({ page }) => {
  const { panel, lan, start, address, qr, toggle, calls, change } = await setup(page, "dark");
  await change({ addresses: [] });
  await lan.click();
  await expect(panel.getByRole("alert")).toContainText("未找到本机局域网地址");
  await expect(start).toBeDisabled();
  await change({ addresses: ["192.168.1.9"], startError: "lan_bind_failed" });
  await panel.getByRole("button", { name: "刷新局域网地址" }).click();
  await expect(address).toHaveValue("192.168.1.9");
  await start.click();
  await expect(panel.getByRole("alert")).toContainText("无法监听该地址");
  await expect(qr).toHaveCount(0);
  await change({ startError: "", stopError: "lan_server_stopped" });
  await start.click();
  await expect(qr).toBeVisible();
  await toggle.click();
  await expect(panel.getByRole("alert")).toContainText("检查网络");
  await expect(toggle).toBeChecked();
  await expect(qr).toBeVisible();
  expect((await calls()).filter(([cmd]: string[]) => cmd === "create_pairing")).toHaveLength(1);
});

test("LAN code consumption, notification availability, local revocation and cloud lockout", async ({ page }) => {
  const { panel, lan, start, address, qr, toggle, cloud, calls } = await setup(page, "light");
  await lan.click();
  await address.selectOption("10.0.0.3");
  await start.click();
  await expect(qr).toBeVisible();
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.emitRemote({
    pairedPhones: [{ phoneId: "phone_a", name: "Phone", platform: "iOS", pairedAt: Date.now(), relayUrl: "https://10.0.0.3:17321", lanDirect: true }],
    onlinePhoneIds: ["phone_a"], pairingRegistered: false,
  }));
  await expect(qr).toHaveCount(0);
  await expect(panel).toContainText("1 台在线");
  await expect(panel).toContainText("局域网直连 https://10.0.0.3:17321");
  await expect(panel).toContainText("局域网直连不支持 Web Push");
  await expect(panel.getByRole("switch", { name: "Web Push" })).toHaveCount(0);
  await expect(panel.getByRole("switch", { name: "Bark" })).toBeChecked();
  await panel.getByRole("switch", { name: "Bark" }).click();
  await expect(panel.getByRole("button", { name: "发送测试推送" })).toBeDisabled();
  expect(await calls()).toContainEqual(["update_config", { input: { push: { webPushEnabled: true, barkEnabled: false } } }]);
  await panel.getByRole("button", { name: "移除设备" }).click();
  await expect(panel).toContainText("设备已移除。");
  await expect(panel.getByText("Phone", { exact: true })).toHaveCount(0);
  expect(await calls()).toContainEqual(["revoke_phone", { phoneId: "phone_a" }]);
  await toggle.click();
  await cloud.click();
  await expect(toggle).not.toBeChecked();
  await expect(panel.getByRole("switch", { name: "Web Push" })).toBeChecked();
  await toggle.click();
  await expect(lan).toBeDisabled();
  await expect(panel.getByLabel("邀请码")).toBeVisible();
  await expect(qr).toHaveCount(0);
});

test("reopening the settings of a running LAN server never creates another pairing token", async ({ page }) => {
  const { panel, lan, start, address, qr, toggle, cloud, calls } = await setup(page, "dark");
  await lan.click();
  await address.selectOption("10.0.0.3");
  await start.click();
  await expect(qr).toBeVisible();
  await page.getByTestId("settings-tab-general").click();
  await page.getByTestId("settings-tab-remote").click();
  await expect(lan).toHaveAttribute("aria-pressed", "true");
  await expect(cloud).toBeDisabled();
  await expect(toggle).toBeChecked();
  await expect(panel).toContainText(fingerprint);
  await expect(qr).toHaveCount(0);
  await toggle.click();
  await expect(start).toBeVisible();
  expect((await calls()).filter(([cmd]: string[]) => cmd === "create_pairing")).toHaveLength(1);
});
