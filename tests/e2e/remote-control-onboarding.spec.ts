import { test, expect, type Page } from "@playwright/test";
import { installCapsuleFixtureStartup } from "./capsuleFixtureStartup";

async function setup(page: Page, themeMode: "dark" | "light" | "black" = "light", keychain?: "new" | "paused") {
  await installCapsuleFixtureStartup(page);
  await page.goto("/");
  const sidebar = page.getByTestId("workspace-sidebar");
  await expect(sidebar).toBeVisible();
  await page.evaluate(async ({ themeMode, keychain }) => {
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
      keychainAccessRequired: !!keychain, relayResumePending: keychain === "paused",
    };
    host.accessRequests = 0;
    let listenerId = 0;
    host.registrations = 0;
    host.writes = [];
    host.deployments = [];
    host.probes = [];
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
      if (cmd === "remote_control_request_keychain_access") {
        host.accessRequests++;
        await new Promise<void>((resolve, reject) => {
          host.answerKeychain = (allow: boolean) => allow ? resolve() : reject(new Error("test-only-denial"));
        });
        if (config.relayResumePending) Object.assign(config, {
          enabled: true, relayUrl: "https://relay.example.test", connectionStatus: "connecting",
        });
        config.keychainAccessRequired = config.relayResumePending = false;
        return structuredClone(config);
      }
      if (cmd === "remote_control_deploy_relay") {
        const usedSaved = !args.apiToken && config.hasCloudflareApiToken === true;
        host.deployments.push({
          origin: args.origin,
          correctToken: args.apiToken === "test-only-token",
          usedSaved,
          updateExisting: args.updateExisting === true,
        });
        args.progress.onmessage("assets");
        if (host.failDeployment) throw host.failDeployment;
        if (host.pauseDeployment) await new Promise(resolve => { host.resumeDeployment = resolve; });
        Object.assign(config, {
          relayUrl: args.origin,
          hasInviteCode: true,
          hasCloudflareApiToken: config.hasCloudflareApiToken || args.apiToken === "test-only-token",
        });
        return structuredClone(config);
      }
      if (cmd === "remote_control_probe_relay") {
        host.probes.push(args);
        if (host.waitForRoute && host.probes.length === 1) throw new Error("relay_http_404");
        if (Object.keys(args).join() !== "relayUrl") throw new Error("Unexpected data on health request");
        const { origin, hostname } = new URL(args.relayUrl);
        const mode = hostname.endsWith(".workers.dev") ? host.publishedMode || "invite" : hostname.split(".")[0];
        if (mode === "missing") throw new Error("relay_http_404");
        if (mode === "legacy") throw new Error("upgrade_relay");
        return { origin, registrationMode: mode };
      }
      if (cmd === "remote_control_update_config") {
        host.writes.push(args.input);
        if (args.input.clearCloudflareApiToken) {
          config.hasCloudflareApiToken = false;
          return structuredClone(config);
        }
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
  }, { themeMode, keychain });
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

test("opening remote settings is passive and denied Keychain access can be retried", async ({ page }, info) => {
  const { panel, address, writes } = await setup(page, "light", "new");
  const authorize = panel.getByRole("button", { name: "授权访问钥匙串" });
  const requests = () => page.evaluate(() => (window as any).__TAURI_INTERNALS__.accessRequests);
  const reply = (allow: boolean) => page.evaluate(value => (window as any).__TAURI_INTERNALS__.answerKeychain(value), allow);
  await expect(authorize).toBeVisible();
  await expect(authorize).toHaveAccessibleDescription(/手机配对密钥.*中继凭据.*推送令牌.*手动开启/);
  await expect(address).toHaveCount(0);
  await page.getByTestId("settings-tab-data").click();
  await page.getByTestId("settings-tab-remote").click();
  await expect(authorize).toBeVisible();
  expect(await requests()).toBe(0);
  await page.getByTestId("settings-dialog").screenshot({ path: info.outputPath("keychain-request.png") });
  await authorize.click();
  await expect(panel.getByTestId("remote-keychain-authorize")).toBeDisabled();
  await reply(false);
  await expect(panel.getByRole("alert")).toContainText("重试");
  await expect(panel).not.toContainText("test-only-denial");
  await expect(authorize).toBeEnabled();
  await expect(address).toHaveCount(0);
  await authorize.click();
  await reply(true);
  await expect(address).toBeVisible();
  await expect(authorize).toHaveCount(0);
  await page.getByTestId("settings-tab-data").click();
  await page.getByTestId("settings-tab-remote").click();
  await expect(address).toBeVisible();
  expect(await requests()).toBe(2);
  expect(await writes()).toEqual([]);
});

test("a paused relay describes the reconnect before requesting Keychain access", async ({ page }, info) => {
  const { panel, writes } = await setup(page, "dark", "paused");
  await page.setViewportSize({ width: 430, height: 700 });
  const resume = panel.getByRole("button", { name: "授权并恢复连接" });
  await expect(resume).toHaveAccessibleDescription(/云中继已暂停/);
  await page.getByTestId("settings-dialog").screenshot({ path: info.outputPath("keychain-resume.png") });
  await resume.click();
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.answerKeychain(true));
  await expect(panel.getByRole("status")).toContainText("连接中");
  await expect(resume).toHaveCount(0);
  expect(await writes()).toEqual([]);
});

for (const theme of ["light", "dark", "black"] as const) {
  test(`relay address starts blank and the Cloudflare guide preserves a draft (${theme})`, async ({ page }, info) => {
    const { panel, address, connect, writes } = await setup(page, theme);
    if (theme === "black") await page.setViewportSize({ width: 430, height: 700 });
    await expect(address).toHaveValue("");
    expect(await address.getAttribute("placeholder")).toBeNull();
    await expect(connect).toBeDisabled();
    const guideButton = panel.getByRole("button", { name: "Cloudflare 自建指南" });
    const guide = page.getByRole("dialog", { name: "在 Cloudflare 自建 MAIN 中继" });
    await address.fill("https://invite.example.test");
    await guideButton.click();
    await expect(guide).toBeVisible();
    await expect(guide.getByRole("link", { name: "Cloudflare 控制台" })).toHaveAttribute("href", "https://dash.cloudflare.com/");
    await expect(guide.getByRole("link", { name: "创建 API 令牌" })).toHaveAttribute("href", "https://dash.cloudflare.com/?to=/:account/api-tokens");
    await expect(guide).toContainText("仅限邀请码");
    await expect(guide).toContainText("填入地址，一键部署");
    await expect(guide.locator('a[href*="github.com"]')).toHaveCount(0);
    expect(await guide.locator(".relay-guide-body").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await guide.screenshot({ path: info.outputPath(`relay-guide-${theme}.png`) });
    await page.keyboard.press("Escape");
    await expect(guide).toBeHidden();
    await expect(guideButton).toBeFocused();
    await guideButton.click();
    await guide.getByRole("button", { name: "去填写地址" }).click();
    await expect(address).toBeFocused();
    await expect(guide).toBeHidden();
    await expect(address).toHaveValue("https://invite.example.test");
    expect(await writes()).toEqual([]);
  });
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

test("Cloudflare deployment needs a separate confirmation and verifies a private relay before QR registration", async ({ page }, info) => {
  const { panel, address, qr, writes, status } = await setup(page);
  const deploy = panel.getByRole("button", { name: "一键部署" });
  const dialog = page.getByRole("dialog", { name: "部署到 Cloudflare" });
  const publish = dialog.getByRole("button", { name: "确认发布并连接" });
  const token = dialog.getByLabel("Cloudflare API 令牌");
  const origin = "https://main.alice.workers.dev";
  const deployments = () => page.evaluate(() => (window as any).__TAURI_INTERNALS__.deployments);
  await expect(deploy).toBeDisabled();
  await address.fill("alice.workers.dev");
  await deploy.click();
  await expect(dialog).toContainText(origin);
  await expect(publish).toBeDisabled();
  await expect(token).toHaveAttribute("type", "password");
  expect(await token.evaluate(el => el.clientHeight)).toBeLessThanOrEqual(44);
  await token.fill("discard");
  await token.press("Enter");
  expect(await deployments()).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await deploy.click();
  await expect(token).toHaveValue("");
  await dialog.screenshot({ path: info.outputPath("relay-confirm-light.png") });
  await token.fill("test-only-token");
  await page.evaluate(() => Object.assign((window as any).__TAURI_INTERNALS__, { pauseDeployment: true, waitForRoute: true }));
  await publish.click();
  await expect(dialog.getByRole("status")).toHaveText("正在上传手机网页…");
  await expect(token).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  expect(await deployments()).toEqual([{ origin, correctToken: true, usedSaved: false, updateExisting: false }]);
  expect(await writes()).toEqual([]);
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.resumeDeployment());
  await expect(dialog).toBeHidden();
  await expect.poll(writes).toEqual([{ relayUrl: origin, enabled: true }]);
  expect(await page.evaluate(() => (window as any).__TAURI_INTERNALS__.probes)).toEqual([{ relayUrl: origin }, { relayUrl: origin }]);
  expect(await deployments()).toHaveLength(1);
  await expect(address).toHaveValue(origin);
  await expect(qr).toHaveCount(0);
  await status({ connectionStatus: "connected" });
  await expect.poll(() => page.evaluate(() => (window as any).__TAURI_INTERNALS__.registrations)).toBe(1);
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.finishQr());
  await expect(qr).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain("test-only-token");
});

test("Cloudflare accepts only workers.dev origins and never echoes provider errors", async ({ page }, info) => {
  const { panel, address, writes } = await setup(page, "black");
  await page.setViewportSize({ width: 430, height: 700 });
  const deploy = panel.getByRole("button", { name: "一键部署" });
  const dialog = page.getByRole("dialog", { name: "部署到 Cloudflare" });
  for (const value of ["https://bad.workers.dev.evil.test", "http://alice.workers.dev", "a.b.workers.dev/path", "a.b.workers.dev#key"]) {
    await address.fill(value);
    await deploy.click();
    await expect(dialog.locator("input")).toHaveCount(0);
    await dialog.getByRole("button", { name: "返回" }).click();
  }
  await address.fill("https://my-relay.alice.workers.dev/");
  await deploy.click();
  await expect(dialog).toContainText("https://my-relay.alice.workers.dev");
  for (const [error, message] of [["deploy_domain", "地址与令牌所属账号不符"], ["deploy_conflict", "已存在"], ["test-only-token", "未能确认部署结果"]]) {
    await page.evaluate(value => { (window as any).__TAURI_INTERNALS__.failDeployment = value; }, error);
    await dialog.getByLabel("Cloudflare API 令牌").fill("test-only-token");
    await dialog.getByRole("button", { name: "确认发布并连接" }).click();
    await expect(dialog.getByRole("alert")).toContainText(message);
    await expect(dialog).not.toContainText("test-only-token");
    await expect(dialog.getByLabel("Cloudflare API 令牌")).toHaveValue("");
  }
  expect(await dialog.locator(".relay-guide-body").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await dialog.screenshot({ path: info.outputPath("relay-confirm-black.png") });
  expect(await writes()).toEqual([]);
});

test("a published address that reports open registration never activates or generates a pairing", async ({ page }) => {
  const { panel, address, qr, writes } = await setup(page, "dark");
  await page.evaluate(() => { (window as any).__TAURI_INTERNALS__.publishedMode = "open"; });
  await address.fill("alice.workers.dev");
  await panel.getByRole("button", { name: "一键部署" }).click();
  await page.getByLabel("Cloudflare API 令牌").fill("test-only-token");
  await page.getByRole("button", { name: "确认发布并连接" }).click();
  await expect(panel.getByRole("alert")).toContainText("已发布");
  await expect(address).toHaveValue("https://main.alice.workers.dev");
  await expect(qr).toHaveCount(0);
  expect(await writes()).toEqual([]);
});

test("existing MAIN relay can be updated via conflict fallback without losing invite code", async ({ page }) => {
  const { panel, address, writes } = await setup(page, "dark");
  const origin = "https://main.alice.workers.dev";
  await address.fill("alice.workers.dev");
  await panel.getByRole("button", { name: "一键部署" }).click();
  const dialog = page.getByRole("dialog", { name: "部署到 Cloudflare" });
  await page.evaluate(() => { (window as any).__TAURI_INTERNALS__.failDeployment = "deploy_conflict"; });
  await dialog.getByLabel("Cloudflare API 令牌").fill("test-only-token");
  await dialog.getByRole("button", { name: "确认发布并连接" }).click();
  await expect(dialog.getByRole("alert")).toContainText("已存在");
  await dialog.getByRole("button", { name: "这是我已有的 MAIN 中继，改为一键更新" }).click();
  await expect(page.getByRole("dialog", { name: "更新 Cloudflare 中继" })).toBeVisible();
  await page.evaluate(() => { (window as any).__TAURI_INTERNALS__.failDeployment = ""; });
  await page.getByLabel("Cloudflare API 令牌").fill("test-only-token");
  await page.getByRole("button", { name: "确认更新并重连" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__TAURI_INTERNALS__.deployments.at(-1))).toEqual({
    origin, correctToken: true, usedSaved: false, updateExisting: true,
  });
  await expect.poll(writes).toEqual([{ relayUrl: origin, enabled: true }]);
});

test("saved Cloudflare API token enables one-click updates without re-entry and can be cleared", async ({ page }, info) => {
  const { panel, address, writes } = await setup(page, "light");
  const origin = "https://main.alice.workers.dev";
  await address.fill("alice.workers.dev");
  await panel.getByRole("button", { name: "一键部署" }).click();
  const dialog = page.getByRole("dialog", { name: "部署到 Cloudflare" });
  await dialog.getByLabel("Cloudflare API 令牌").fill("test-only-token");
  await dialog.getByRole("button", { name: "确认发布并连接" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(writes).toEqual([{ relayUrl: origin, enabled: true }]);
  await page.evaluate(() => { (window as any).__TAURI_INTERNALS__.emitRemote({ connectionStatus: "connected" }); });
  await expect.poll(() => page.evaluate(() => (window as any).__TAURI_INTERNALS__.registrations)).toBe(1);
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.finishQr());
  await panel.getByRole("button", { name: "一键更新中继" }).click();
  const updateDialog = page.getByRole("dialog", { name: "更新 Cloudflare 中继" });
  await expect(updateDialog).toContainText("已保存");
  const submit = updateDialog.getByRole("button", { name: "确认更新并重连" });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(updateDialog).toBeHidden();
  await expect.poll(() => page.evaluate(() => (window as any).__TAURI_INTERNALS__.deployments.at(-1))).toEqual({
    origin, correctToken: false, usedSaved: true, updateExisting: true,
  });
  await expect.poll(writes).toEqual([
    { relayUrl: origin, enabled: true },
    { enabled: false },
    { relayUrl: origin, enabled: true },
  ]);
  await page.evaluate(() => {
    (window as any).__TAURI_INTERNALS__.emitRemote({
      connectionStatus: "connected",
      pairedPhones: [{ phoneId: "phone_1", name: "Phone", platform: "ios", pairedAt: Date.now(), revoked: false }],
    });
  });
  await expect.poll(() => page.evaluate(() => (window as any).__TAURI_INTERNALS__.registrations)).toBe(2);
  await page.evaluate(() => (window as any).__TAURI_INTERNALS__.finishQr());
  await panel.getByRole("button", { name: "一键更新中继" }).click();
  await updateDialog.screenshot({ path: info.outputPath("relay-saved-token.png") });
  await updateDialog.getByRole("button", { name: "清除" }).click();
  await expect(updateDialog.getByText("已保存")).toHaveCount(0);
  await expect(updateDialog.getByRole("button", { name: "确认更新并重连" })).toBeDisabled();
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain("test-only-token");
});
