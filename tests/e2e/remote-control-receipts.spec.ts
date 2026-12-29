import { expect, test } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

test("remote settings only report confirmed removal, pairing and push outcomes", async ({ page }) => {
  await installCapsuleFixtureStartup(page);
  await page.goto("/");
  const sidebar = page.getByTestId("workspace-sidebar");
  await expect(sidebar).toBeVisible();
  await page.evaluate(async () => {
    const url = performance.getEntriesByType("resource")
      .find(entry => new URL(entry.name).pathname === "/src/store/useAppStore.ts")!.name;
    const { useAppStore } = await import(url);
    useAppStore.getState().setConfig((config: object) => ({ ...config, language: "zh" }));
    const host = (window as any).__TAURI_INTERNALS__;
    const nativeInvoke = host.invoke;
    const callbacks = new Map<number, (event: object) => void>();
    let listenerId = 0;
    let pushes = 0;
    const phone = {
      phoneId: "ph_device_a", name: "Studio Phone", platform: "iOS", pairedAt: Date.now(),
      relayUrl: "https://relay.example.test",
      revoked: false, revocationConfirmed: false,
    };
    const state = {
      enabled: true, relayUrl: "https://relay.example.test", roomId: "room-for-testing",
      connectionStatus: "connected", onlinePhoneIds: [phone.phoneId], pairedPhones: [phone],
      push: { webPushEnabled: true, barkEnabled: true, ntfyEnabled: true },
    };
    host.transformCallback = (fn: (event: object) => void) => {
      callbacks.set(++listenerId, fn);
      return listenerId;
    };
    host.invoke = async (cmd: string, args: any = {}) => {
      if (cmd === "plugin:event|listen" && args.event === "remote-control-status") {
        host.emitRemoteState = (patch: object) => {
          Object.assign(state, { pairedPhones: [phone] }, patch);
          callbacks.get(args.handler)?.({ payload: structuredClone(state) });
        };
        return args.handler;
      }
      switch (cmd) {
        case "remote_control_get_state": return structuredClone(state);
        case "remote_control_read_audit_log": return [];
        case "remote_control_revoke_phone":
          phone.revoked = true;
          state.onlinePhoneIds = [];
          host.confirmRemoval = () => {
            phone.revocationConfirmed = true;
            host.emitRemoteState({});
          };
          return structuredClone(state);
        case "remote_control_create_pairing":
          return { roomId: state.roomId, expiresAt: Date.now() + 300_000, svg: "<svg/>" };
        case "remote_control_test_push":
          return pushes++ ? [] : [
            { channel: "Web Push", status: "no_subscription", sent: 0, failed: 0 },
            { channel: "Bark", status: "accepted", sent: 1, failed: 0, httpStatus: 200 },
            { channel: "ntfy", status: "failed", sent: 0, failed: 1, httpStatus: 403 },
          ];
        default: return nativeInvoke(cmd, args);
      }
    };
  });
  await sidebar.getByRole("button", { name: "系统设置", exact: true }).click();
  await page.getByTestId("settings-tab-remote").click();
  const panel = page.getByTestId("remote-control-settings");
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.emitRemoteState({
    onlinePhoneIds: [], missingPairingKeyIds: ["ph_device_a"],
  }));
  await expect(panel.getByText("需重新配对", { exact: true })).toBeVisible();
  await expect(panel.getByRole("alert")).toContainText("扫描新二维码");
  await expect(panel.getByRole("button", { name: "生成配对二维码" })).toBeEnabled();
  await expect(panel.getByRole("img", { name: "配对二维码" })).toHaveCount(0);
  await page.evaluate(async () => {
    const host = (window as any).__TAURI_INTERNALS__;
    const [old] = (await host.invoke("remote_control_get_state")).pairedPhones;
    host.emitRemoteState({
      onlinePhoneIds: ["ph_device_new"],
      pairedPhones: [old, { ...old, phoneId: "ph_device_new" }],
    });
  });
  await expect(panel.getByText("需重新配对", { exact: true })).toBeVisible();
  await expect(panel.getByText("在线", { exact: true })).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.emitRemoteState({
    onlinePhoneIds: ["ph_device_a"], missingPairingKeyIds: [],
  }));
  await expect(panel.getByText("需重新配对", { exact: true })).toHaveCount(0);
  await panel.getByRole("button", { name: "移除设备" }).click();
  await expect(panel.getByText(/本机已禁用，等待中继确认移除/)).toBeVisible();
  await expect(panel.getByText("中继已确认移除设备。")).toHaveCount(0);
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.confirmRemoval());
  await expect(panel.getByText("中继已确认移除设备。")).toBeVisible();
  await expect(panel.getByText(/等待中继确认移除/)).toHaveCount(0);
  await panel.getByRole("button", { name: "生成配对二维码" }).click();
  const qr = panel.getByRole("img", { name: "配对二维码" });
  await expect(qr).toBeVisible();
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.emitRemoteState({ pairingError: "storage unavailable" }));
  await expect(qr).toHaveCount(0);
  await expect(panel.getByText(/配对保存失败/)).toBeVisible();
  const send = panel.getByRole("button", { name: "发送测试推送" });
  await send.click();
  await expect(panel.getByText("Web Push · 暂无订阅")).toBeVisible();
  await expect(panel.getByText(/Bark · 服务端接受 1 条，失败 0 条/)).toBeVisible();
  await expect(panel.getByText(/ntfy · 服务端接受 0 条，失败 1 条/)).toBeVisible();
  await send.click();
  await expect(panel.getByText("未启用任何推送通道。")).toBeVisible();
  await expect(panel.getByText(/服务端接受/)).toHaveCount(0);
});
