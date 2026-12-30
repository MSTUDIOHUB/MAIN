// Invoked by Rust's lan_browser_roundtrip with a disposable host and QR link.
// Trust only the public key of the test listener in this Chromium instance.
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { chromium, expect } from "@playwright/test";

const link = new URL(process.env.MAIN_TEST_LAN_LINK);
assert.equal(link.hostname, "127.0.0.1");
assert.equal(link.protocol, "https:");
const cert = new X509Certificate(readFileSync(process.env.MAIN_TEST_LAN_CERT));
assert.equal(cert.fingerprint256, process.env.MAIN_TEST_LAN_FINGERPRINT);
const pin = createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("base64");
const browser = await chromium.launch({ args: ["--ignore-certificate-errors-spki-list=" + pin] });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const requests = [];
  const errors = [];
  context.on("request", request => requests.push(new URL(request.url())));
  context.on("weberror", event => errors.push(event.error().message));
  const page = await context.newPage();
  await page.goto(link.origin);
  await expect(page.getByRole("heading", { name: "局域网直连" })).toBeVisible();
  assert.equal(await page.evaluate(() => window.isSecureContext && !!crypto.subtle), true);
  await page.goto(link.href);
  await expect(page.locator(".model-control")).toHaveText("LAN-DEMO");
  assert.equal(new URL(page.url()).hash, "");
  await page.reload();
  await expect(page.locator(".model-control")).toHaveText("LAN-DEMO");
  const preview = page.getByTestId("visualize-custom");
  await expect(preview).toHaveAttribute("data-ready", "true", { timeout: 10000 });
  const frame = preview.frameLocator("iframe");
  await frame.getByRole("button", { name: "Test" }).tap();
  await expect(frame.locator("output")).toHaveText("2");
  assert.ok(requests.some(url => url.pathname.startsWith("/assets/visualizeWorker-")));
  assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
  await page.getByRole("button", { name: "项目", exact: true }).click();
  const switcher = page.getByTestId("workbench-surface-menu-button");
  await switcher.tap();
  await expect(page.getByRole("menuitemradio", { name: "MAIN", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("menuitemradio", { name: "MAIN Canvas" })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(switcher).toBeFocused();
  await page.getByRole("button", { name: "连接与通知" }).click();
  await expect(page.getByRole("dialog")).toContainText("当前通过局域网直连电脑");
  await expect(page.getByRole("button", { name: /Web Push/ })).toHaveCount(0);
  await page.getByRole("button", { name: "关闭", exact: true }).click();

  const other = await context.newPage();
  await other.goto(link.origin);
  await expect(other.locator(".model-control")).toHaveText("LAN-DEMO");
  await expect(page.getByRole("button", { name: "接管连接" })).toBeVisible();

  // The same fragment cannot create a second device.
  const replay = await browser.newPage();
  await replay.goto(link.href);
  await expect(replay.getByRole("status")).toContainText("配对被拒绝");
  await replay.close();

  // The test host revokes this synthetic device on receipt of this command.
  await other.getByRole("button", { name: "在此新建对话" }).click();
  await expect(other.getByText("设备已移除", { exact: true })).toBeVisible();
  await other.reload();
  await expect(other.getByText("未配对", { exact: true })).toBeVisible();
  assert.ok(requests.every(url => url.origin === link.origin && !url.hash && !/^\/(health|api|sw\.js)/.test(url.pathname)));
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
