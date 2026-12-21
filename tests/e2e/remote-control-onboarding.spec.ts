import { test, expect, type Page } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

async function setup(page: Page, themeMode: "dark" | "light" | "black" = "light") {
  await installCapsuleFixtureStartup(page);
  await page.goto("/");
  const sidebar = page.getByTestId("workspace-sidebar");
  await expect(sidebar).toBeVisible();
  await page.evaluate(async themeMode => {
    const url = performance.getEntriesByType("resource")
      .find(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
    const { useAppStore } = await import(url);
    useAppStore.getState().setConfig((config: object) => ({ ...config, language: "zh", themeMode }));
    const host = (window as any).__TAURI_INTERNALS__;
    const previous = host.invoke;
    const callbacks = new Map<number, (event: object) => void>();
    const config = {
      enabled: false, relayUrl: "", roomId: "local-fixture", pairedPhones: [], connectionStatus: "disconnected",
      onlinePhoneIds: [], statusMessage: "", pairingRegistered: false, push: { webPushEnabled: true },
    };
    let listenerId = 0;
    host.registrations = 0;
    host.writes = [];
    host.transformCallback = (fn: (event: object) => void) => { callbacks.set(++listenerId, fn); return listenerId; };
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
      if (cmd === "remote_control_probe_relay") {
        if (Object.keys(args).join() !== "relayUrl") throw new Error("Unexpected data on health request");
        const { origin, hostname } = new URL(args.relayUrl);
        const mode = hostname.split(".")[0];
        if (mode === "missing") throw new Error("relay_http_404");
        if (mode === "legacy") throw new Error("upgrade_relay");
        return { origin, registrationMode: mode };
      }
      if (cmd === "remote_control_update_config") {
        host.writes.push(args.input);
        Object.assign(config, args.input, { connectionStatus: "connecting", pairingRegistered: false });
        return structuredClone(config);
      }
      if (cmd === "remote_control_create_pairing") {
        host.registrations++;
        if (config.connectionStatus !== "connected") throw new Error("not connected");
        return new Promise(resolve => {
          host.finishQr = () => {
            host.emitRemote({ pairingRegistered: true });
            resolve({ svg: "<svg/>", roomId: config.roomId, expiresAt: Date.now() + 300000, pairingUrl: "#sample" });
          };
        });
      }
      return previous(cmd, args);
    };
  }, themeMode);
  await sidebar.getByRole("button", { name: "系统设置", exact: true }).click();
  await page.getByTestId("settings-tab-remote").click();
  const panel = page.getByTestId("remote-control-settings");
  return {
    panel, address: panel.getByLabel("中继服务器地址"), connect: panel.getByRole("button", { name: "连接并生成二维码" }),
    invite: panel.getByLabel("邀请码"), qr: panel.getByRole("img", { name: "配对二维码" }),
    writes: () => page.evaluate(() => (window as any).__TAURI_INTERNALS__.writes),
    status: (patch: object) => page.evaluate(patch => (window as any).__TAURI_INTERNALS__.emitRemote(patch), patch),
  };
}

test("one action connects an open relay and waits for the host and the registered QR", async ({ page }, info) => {
  const { panel, address, connect, invite, qr, status, writes } = await setup(page);
  await expect(invite).toHaveCount(0);
  await expect(panel.getByText("推送通知")).toHaveCount(0);
  await address.fill("https://open.example.test/health");
  await page.getByTestId("settings-dialog").screenshot({ path: info.outputPath("before-connection.png") });
  await connect.click();
  await expect.poll(writes).toEqual([{ relayUrl: "https://open.example.test", enabled: true }]);
  await expect(qr).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__TAURI_INTERNALS__.registrations)).toBe(0);
  await status({ connectionStatus: "connected" });
  await expect.poll(() => page.evaluate(() => (window as any).__TAURI_INTERNALS__.registrations)).toBe(1);
  await expect(qr).toHaveCount(0);
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.finishQr());
  await expect(qr).toBeVisible();
  await status({ connectionStatus: "reconnecting", pairingRegistered: false });
  await expect(qr).toHaveCount(0);
  await status({ connectionStatus: "connected", pairingRegistered: false });
  await expect(qr).toHaveCount(0);
  await status({ pairingRegistered: true });
  await expect(qr).toBeVisible();
  expect(await page.evaluate(() => (window as any).__TAURI_INTERNALS__.registrations)).toBe(1);
  await expect(panel.getByText(/配对后可访问 MAIN 全部项目/)).toBeVisible();
  await status({ pairedPhones: [{ name: "Test phone", phoneId: "phone_001", pairedAt: Date.now() }] });
  await expect(qr).toHaveCount(0);
  await expect(panel.getByText("网页工作台权限")).toHaveCount(0);
});

test("wrong domains and closed or obsolete relays never enable the host or create a QR", async ({ page }) => {
  const { panel, address, connect, invite, qr, writes } = await setup(page, "dark");
  for (const [mode, error] of [["missing", "HTTP 404"], ["closed", "尚未开放注册"], ["legacy", "版本不匹配"]]) {
    await address.fill("https://" + mode + ".example.test");
    await connect.click();
    await expect(panel.getByRole("alert")).toContainText(error);
    await expect(invite).toHaveCount(0);
    await expect(qr).toHaveCount(0);
    expect(await writes()).toEqual([]);
  }
});

test("a private relay asks only after discovery and never carries a typed invite to another server", async ({ page }) => {
  const { panel, address, connect, invite, writes } = await setup(page, "black");
  await page.setViewportSize({ width: 560, height: 740 });
  await address.fill("https://invite.example.test");
  await connect.click();
  await expect(invite).toBeVisible();
  await invite.fill("only-for-first");
  await address.fill("https://invite.second.test");
  await expect(invite).toHaveCount(0);
  await connect.click();
  await expect(invite).toHaveValue("");
  expect(await writes()).toEqual([]);
  await invite.fill("demo-only");
  await connect.click();
  await expect.poll(writes).toEqual([{ relayUrl: "https://invite.second.test", enabled: true, inviteCode: "demo-only" }]);
  expect(await panel.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
});
