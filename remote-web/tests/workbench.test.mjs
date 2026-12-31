// Run with node --test remote-web/tests/workbench.test.mjs after installing both packages.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect, webkit } from "@playwright/test";
import { createServer } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
let browser, server, origin;
before(async () => {
  server = await createServer({
    root, mode: "test", server: { host: "127.0.0.1", port: 0, hmr: false }, logLevel: "error",
  });
  await server.listen();
  origin = server.resolvedUrls.local[0];
  browser = await (process.env.MAIN_REMOTE_TEST_WEBKIT === "1" ? webkit : chromium).launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

async function open(t, options = {}) {
  const context = await browser.newContext({
    viewport: { width: 768, height: 880 }, serviceWorkers: "block", hasTouch: true,
  });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(({ legacy }) => {
    const secret = new Uint8Array(32);
    const creds = {
      phoneId: "phone_test", relayOrigin: location.origin, roomId: "web-test-room",
      roomEpoch: 1, pairedAt: Date.now(), phoneAuthToken: "fixture-auth-token", phoneKeyB64: "A".repeat(43),
    };
    if (legacy && !sessionStorage.getItem("started")) {
      localStorage.setItem("main.remote.paired.v1", JSON.stringify(creds));
      sessionStorage.setItem("started", "1");
    }
    const workspace = { path: "/demo", name: "Orbit", available: true };
    const sessionTarget = { workspaceKey: workspace.path, sessionKey: "session-1", sessionEpoch: "epoch-1" };
    const session = {
      type: "snapshot", protocolVersion: 1, seq: 1,
      workspace, workspaces: [workspace], sessionTarget, stopTarget: null, activeSessionId: 1,
      sessions: [{ id: 1, title: "测试", active: true }, { id: 2, title: "第二个会话", active: false }],
      activeSessionKey: sessionTarget.sessionKey, agentStatus: "idle", isGenerating: false,
      models: [{ id: "m", label: "Model name", active: true }], canGuide: false, guidanceTarget: null,
      blocks: [
        { type: "user", id: 1, content: "请修复购物车总数下限" },
        { type: "agent", id: 2, turnId: "turn-a", content: "已确认最小购买数量为 1。" },
        { type: "tool", id: 3, toolName: "编辑", toolStatus: "executed", diff: {
          path: "cart.ts", lines: [{ type: "added", text: "return Math.max(1, n - 1);" }], added: 1, removed: 0,
        } },
      ],
      activeActionRequest: null, planArtifacts: [], reasoningVisible: false, pendingWarning: null, language: "zh",
    };
    const app = window.fixture = { creds, frames: [], connections: 0, session };
    let seq = 0;
    window.WebSocket = class {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 0;
      constructor(url) { if (new URL(url).pathname === '/ws') { app.socket = this; app.connections++; } }
      open() { this.readyState = 1; this.onopen({}); }
      receive(data) { this.onmessage({ data: JSON.stringify(data) }); }
      async payload(payload) {
        const { encryptCipherFrame } = await import(location.origin + "/src/crypto.ts");
        const { splitRemotePayload } = await import(location.origin + "/@fs/" + window.framingPath);
        for (const chunk of splitRemotePayload(payload)) {
          const frame = await encryptCipherFrame({
            secret, roomId: creds.roomId, fromRole: "desktop", phoneId: creds.phoneId, dir: "d2c",
            seq: ++seq, epoch: 1, noncePrefix: new Uint8Array(4), payload: chunk,
          });
          this.receive(frame);
        }
      }
      async send(raw) {
        if (raw === "ping") { this.onmessage({ data: "pong" }); return; }
        const frame = JSON.parse(raw);
        if (frame.type !== "cipher") {
          app.frames.push(frame);
          return;
        }
        const { decryptCipherFrame } = await import(location.origin + "/src/crypto.ts");
        const payload = await decryptCipherFrame({
          secret, expectedRoomId: creds.roomId, expectedFromRole: "phone", expectedPhoneId: creds.phoneId,
          expectedDir: "c2d", minSeqExclusive: 0, pairing: false, frame,
        });
        app.frames.push(payload);
        if (app.handleCollaboration && payload.commandId) {
          const preview = payload.action === "preview" ? { title: "修复音量保存", targets: ["volume.cjs"],
            report: "已提交修改，等待核对。", activity: [{kind:"tool",text:"read_file volume.cjs"}],
            drafts: [{path:"volume.cjs",before:"null",after:"value"}] } : undefined;
          const deletion = payload.action === "review_delete" ? { reviewId: "review-A", members: 3, batches: 2,
            drafts: ["volume.cjs"], draftCount: 1, uncertain: 0 } : undefined;
          await this.payload({type:"command_ack",commandId:payload.commandId,ok:true,preview,deletion});
        }
        if (payload.type === "request_snapshot") await this.payload(session);
        if (payload.type === "workbench" && payload.action.kind === "history") {
          await this.payload({ type: "workbench_result", commandId: payload.commandId, ok: true,
            result: { kind: "history", more: false, blocks: Array.from({ length: 20 }, (_, i) =>
              ({ id: i + 1, type: "user", content: "早期消息 " + (i + 1) })) } });
        }
        if (payload.type === "workbench" && payload.action.kind === "message") {
          await this.payload({ type: "workbench_result", commandId: payload.commandId, ok: true,
            result: { kind: "message", text: "完整消息" } });
        }
        if (payload.type === "workbench" && payload.action.kind === "skills") {
          const action = payload.action;
          if (action.change?.reference === "row1") app.skillMode = action.change.mode;
          await this.payload({ type: "workbench_result", commandId: payload.commandId, ok: true, result: {
            kind: "skills", entries: [{ id: "sprites", name: "Sprite tools", enabled: true, isPackage: true,
              packageEntries: action.openPackageId === "sprites" ? [
                { name: "tile-builder", description: "Build tiles.", mode: app.skillMode || "auto", reference: "row1",
                  authorAllowsAuto: true, overridden: !!app.skillMode },
                { name: "icon-generator", description: "Create an icon.", mode: "manual", reference: "row2",
                  authorAllowsAuto: false, overridden: false },
              ] : undefined,
            }],
          } });
        }
        if (payload.type === "workbench" && payload.action.kind === "knowledge") {
          await this.payload({ type: "workbench_result", commandId: payload.commandId, ok: true, result: {
            kind: "knowledge", entries: [{ id: "guides", enabled: true, indexRevision: "rev4", name: "项目规范" },
              { id: "private", enabled: false, indexRevision: "rev5", name: "未启用" }],
          } });
        }
        if (payload.type === "workbench" && payload.action.kind === "settings") {
          await this.payload({ type: "workbench_result", commandId: payload.commandId, ok: true, result: {
            kind: "settings", entries: [
              { name: "Language", value: session.language || "zh" },
              { name: "Theme", value: "black" },
              { name: "Model", value: "local" },
            ],
          } });
        }
        if (payload.type === "workbench" && payload.action.kind === "read") {
          await this.payload({ type: "workbench_result", commandId: payload.commandId, ok: true,
            result: { kind: "read", path: payload.action.path, line: 1, total: 1, version: "r1", text: "export const total = 1;",
              ...app.previews?.[payload.action.path] } });
        }
        if (payload.type === "workbench" && payload.action.kind === "list") {
          await this.payload({ type: "workbench_result", commandId: payload.commandId, ok: true,
            result: { kind: "list", path: ".", files: Object.keys(app.previews || { "cart.ts": {} })
              .map(name => ({ name, directory: false })) } });
        }
      }
      close(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
    };
  }, options);
  await page.addInitScript(path => { window.framingPath = path; },
    fileURLToPath(new URL("../../src/lib/remoteControl/framing.ts", import.meta.url)));
  await page.goto(origin + (options.qr ? "#r=web-test-room&t=mock-pair&pk=" + "A".repeat(43) : ""));
  if (options.legacy || options.qr) await page.waitForFunction(() => !!window.fixture.socket);
  return page;
}

async function connect(t) {
  const page = await open(t, { legacy: true });
  await page.evaluate(() => {
    const { socket } = window.fixture;
    socket.open();
    socket.receive({ type: "hello_ok", protocolVersion: 1, roomEpoch: 1, desktopOnline: true });
  });
  await expect(page.locator(".chat")).toBeVisible();
  return page;
}

test("phone package rows disclose details on tap and send only the selected Skill setting", async t => {
  const page = await connect(t);
  await page.setViewportSize({ width: 390, height: 844 });
  const button = name => page.getByRole("button", { name, exact: true });
  await button("项目").tap();
  await button("技能").tap();
  await button("Sprite tools").tap();
  const tile = page.getByRole("combobox", { name: "tile-builder: 使用方式" });
  const icon = page.getByRole("combobox", { name: "icon-generator: 使用方式" });
  await expect(tile).toHaveValue("auto");
  await expect(icon).toHaveValue("manual");
  await expect(icon.locator('option[value="auto"]')).toBeDisabled();
  await expect(page.getByText("Create an icon.")).toBeHidden();
  await button("icon-generator").tap();
  await expect(page.getByText("作者仅允许手动调用", { exact: false })).toBeVisible();
  if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) {
    await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "skill-package.png" });
  }
  await tile.selectOption("disabled");
  await expect(tile).toHaveValue("disabled");
  await expect(icon).toHaveValue("manual");
  await button("tile-builder").tap();
  await expect(page.getByText("Create an icon.")).toBeHidden();
  await button("恢复技能包默认设置").tap();
  await expect(tile).toHaveValue("auto");
  assert.deepEqual(await page.evaluate(() => window.fixture.frames.filter(f => f.action?.change).map(f => f.action.change)),
    [{ reference: "row1", mode: "disabled" }, { reference: "row1", mode: null }]);
  await page.setViewportSize({ width: 320, height: 700 });
  assert.ok(await page.locator(".rw-package-row").evaluateAll(rows => rows.every(row => row.scrollWidth <= row.clientWidth)));
});

test("a silent desktop gets one read-only retry and manual resync restores the workbench", async t => {
  const page = await open(t, { legacy: true });
  const hello = () => page.evaluate(() => {
    const { socket } = window.fixture;
    socket.open();
    socket.receive({ type: "hello_ok", protocolVersion: 1, roomEpoch: 1, desktopOnline: true });
  });
  // Drop every reply on the first socket, as when relay presence outlives a pairing.
  await page.evaluate(() => { window.fixture.socket.payload = async () => {}; });
  await hello();
  await expect(page.locator(".status-line")).toHaveText("等待电脑同步");
  const retry = page.getByRole("button", { name: "重新同步", exact: true });
  await expect(retry).toBeVisible({ timeout: 16_000 });
  await expect(page.locator(".banner")).toContainText("需重新配对");
  assert.deepEqual(await page.evaluate(() => window.fixture.frames
    .filter(f => f.type !== "phone_hello").map(f => f.type)), ["request_snapshot", "request_snapshot"]);
  await retry.click();
  await page.waitForFunction(() => window.fixture.connections === 2);
  await hello();
  await expect(page.locator(".chat")).toBeVisible();
  await expect(page.locator(".banner")).toHaveCount(0);
});

test("project names only toggle their own sessions across navigation, reordering and folded screens", async t => {
  const page = await connect(t);
  const sidebar = page.locator(".sidebar");
  const button = name => sidebar.getByRole("button", { name, exact: true });
  const group = (name, expanded) => expect(button(name)).toHaveAttribute("aria-expanded", String(expanded));
  await page.evaluate(async () => {
    const { session, socket } = window.fixture;
    const project = (name, title) => ({ name, path: "/" + name, available: true, recentSessions: [{ id: 1, title }] });
    session.workspaces = [session.workspace, project("Delta", "跨项目检查"), project("Luna", "动画"),
      { ...project("Chats", "闲聊"), global: true }];
    await socket.payload({ ...session, seq: 2 });
  });
  await button("Orbit").click();
  await button("Delta").click();
  await group("Orbit", false);
  await group("Delta", false);
  await expect(button("测试")).toBeHidden();
  await expect(button("跨项目检查")).toBeHidden();
  await expect(button("动画")).toBeVisible();
  await button("聊天").click();
  await expect(button("闲聊")).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "项目", exact: true }).click();
  await button("Luna").click();
  await button("Delta").click();
  await group("Orbit", false);
  await group("Luna", false);
  await group("Delta", true);
  assert.equal(await page.evaluate(() => window.fixture.frames.some(m => m.type === "switch_session")), false);
  await button("跨项目检查").click();
  await page.waitForFunction(() => window.fixture.frames.some(m => m.type === "switch_session"));
  const cmd = await page.evaluate(() => window.fixture.frames.find(m => m.type === "switch_session"));
  assert.deepEqual([cmd.workspaceKey, cmd.sessionId], ["/Delta", 1]);
  await page.evaluate(async commandId => {
    const { session, socket } = window.fixture;
    const [orbit, delta, luna, global] = session.workspaces;
    const target = { sessionKey: "/Delta:1", sessionEpoch: "epoch-B", workspaceKey: delta.path };
    await socket.payload({ type: "command_ack", commandId, ok: true });
    await socket.payload({ ...session, seq: 3, workspace: delta, sessionTarget: target,
      activeSessionKey: target.sessionKey, sessions: [{ ...delta.recentSessions[0], active: true }],
      workspaces: [luna, { ...orbit, recentSessions: session.sessions }, delta, global] });
    await socket.payload({ type: "delta", baseSeq: 3, seq: 4, upsertBlocks: [
      { type: "agent", id: 8, content: "更新后继续" },
    ] });
  }, cmd.commandId);
  await expect(page.getByText("更新后继续")).toBeVisible();
  await page.setViewportSize({ width: 820, height: 880 });
  await group("Orbit", false);
  await group("Luna", false);
  await group("聊天", false);
  await group("Delta", true);
  await expect(button("跨项目检查")).toHaveAttribute("aria-current", "true");
  await expect(button("Delta")).toHaveAttribute("aria-current", "true");
  await expect(button("Delta")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(sidebar.locator(".session-row[data-active=true]")).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await button("Orbit").click();
  await expect(button("测试")).toBeVisible();
  await group("Luna", false);
  await group("聊天", false);
  await button("Delta").click();
  await button("打开项目 Luna").click();
  await page.waitForFunction(() => window.fixture.frames.some(m => m.type === "switch_session" && m.workspaceKey === "/Luna"));
  await page.evaluate(async () => {
    const { socket, frames, session } = window.fixture;
    const cmd = frames.find(m => m.type === "switch_session" && m.workspaceKey === "/Luna" && m.sessionId === 0);
    const [orbit, delta, luna, global] = session.workspaces;
    await socket.payload({ type: "command_ack", commandId: cmd.commandId, ok: true });
    await socket.payload({ ...session, seq: 5, workspace: luna, activeSessionKey: "/Luna:1",
      sessionTarget: { sessionKey: "/Luna:1", sessionEpoch: "epoch-C", workspaceKey: luna.path },
      sessions: [{ ...luna.recentSessions[0], active: true }, { id: 2, title: "更早的历史" }],
      workspaces: [luna, delta, { ...orbit, recentSessions: session.sessions }, global] });
  });
  await expect(button("更早的历史")).toBeVisible();
  await group("Luna", true);
  await group("Delta", false);
  await group("聊天", false);
  await group("Orbit", true);
});

test("unpaired guide copies only the relay origin, shows the registration policy and recovers after failure", async t => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, serviceWorkers: "block", hasTouch: true,
  });
  t.after(() => page.close());
  page.setDefaultTimeout(4500);
  let mode = "open";
  const checks = [];
  await page.context().addCookies([{ name: "fixture", value: "private", url: origin }]);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async text => { window.copied = text; },
    } });
  });
  await page.route("**/health", route => {
    checks.push(route.request());
    if (mode === "failed") return route.fulfill({ status: 404, body: "error code: 1042" });
    const json = mode === "legacy"
      ? { ok: true, protocolVersion: 1, inviteRequired: false }
      : { ok: true, service: "main-remote-relay", protocolVersion: 1, registrationMode: mode };
    return route.fulfill({ json });
  });
  await page.goto(origin + "?private=test-value#pk=test-secret");
  await expect(page.getByText("此中继无需邀请码。")).toBeVisible();
  await expect(page.getByText(/系统设置 → 手机远程控制/)).toBeVisible();
  await expect(page.getByText(/连接并生成二维码/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "用手机相机扫码" })).toBeVisible();
  const relayOrigin = new URL(origin).origin;
  await expect(page.locator(".pair-guide code")).toHaveText(relayOrigin);
  await expect(page.locator(".pair-guide")).not.toContainText("test-secret");
  assert.equal(checks.length, 1);
  assert.equal(checks[0].url(), relayOrigin + "/health");
  assert.equal(await checks[0].headerValue("referer"), null);
  assert.equal(await checks[0].headerValue("cookie"), null);
  for (const [width, height, theme] of [[390, 844, "light"], [768, 880, "dark"], [320, 380, "black"]]) {
    await page.setViewportSize({ width, height });
    await page.getByLabel("网页主题").selectOption(theme);
    assert.ok(await page.locator(".pair-guide").evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.getByRole("heading", { name: "用手机相机扫码" }).scrollIntoViewIfNeeded();
    if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) {
      await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "pair-" + width + ".png" });
    }
  }
  const button = page.getByRole("button", { name: "复制中继地址" });
  await expect(button).toHaveText("");
  await button.click();
  assert.equal(await page.evaluate(() => window.copied), relayOrigin);
  mode = "closed";
  await page.reload();
  await expect(page.getByText(/尚未开放注册/)).toBeVisible();
  mode = "failed";
  const recheck = page.getByRole("button", { name: "重新检查中继" });
  await recheck.click();
  await expect(page.getByText(/无法确认此地址/)).toBeVisible();
  mode = "invite";
  await recheck.click();
  await expect(page.getByText(/电脑上填写管理员提供的邀请码/)).toBeVisible();
  await expect(recheck).toHaveCount(0);
  mode = "legacy";
  await page.reload();
  await expect(page.getByText(/请根据电脑端的提示连接/)).toBeVisible();
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new Error("blocked"); };
  });
  await button.click();
  await expect(page.getByText(/请手动选中/)).toBeVisible();
});

test("legacy pairing migrates to IndexedDB, 4001 pauses until explicit takeover, revocation forgets credentials", async t => {
  const page = await connect(t);
  const saved = () => page.evaluate(async () => {
    const { loadCredentials } = await import(location.origin + "/src/storage.ts");
    return !!await loadCredentials();
  });
  assert.equal(await page.evaluate(() => localStorage.getItem("main.remote.paired.v1") === null), true);
  assert.equal(await saved(), true);
  await page.evaluate(() => window.fixture.socket.close(4001));
  await expect(page.getByText("接管连接")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForTimeout(1500);
  assert.equal(await page.evaluate(() => window.fixture.connections), 1);
  await page.getByText("接管连接").click();
  await page.waitForFunction(() => window.fixture.connections === 2);
  await page.evaluate(() => {
    window.fixture.socket.open();
    window.fixture.socket.receive({ type: "revoked" });
  });
  await expect(page.getByText("设备已移除")).toBeVisible();
  await expect(page.locator(".chat")).toHaveCount(0);
  assert.equal(await saved(), false);
});

test("Strict Mode consumes QR once, retry before submission and prompt rescan after a submitted pairing", async t => {
  const page = await open(t, { qr: true });
  assert.equal(new URL(page.url()).hash, "");
  await page.evaluate(() => window.fixture.socket.close());
  await page.getByRole("button", { name: "重试配对" }).click();
  await page.evaluate(() => window.fixture.socket.open());
  await page.waitForFunction(() => window.fixture.frames[0]?.type === "phone_pair");
  await page.evaluate(() => window.fixture.socket.close());
  await expect(page.getByText(/二维码可能已使用/)).toBeVisible();
  assert.equal(await page.evaluate(() => window.fixture.connections), 2);
});

test("opening the QR link in the same unpaired tab or rescanning there submits once per code", async t => {
  const page = await open(t);
  for (const attempt of [1, 2]) {
    await expect(page.locator(".pair-guide")).toBeVisible();
    await page.evaluate(n => { location.hash = "r=web-test-room&t=mock-" + n + "&pk=" + "A".repeat(43); }, attempt);
    await page.waitForFunction(n => window.fixture.connections === n, attempt);
    assert.equal(new URL(page.url()).hash, "");
    await page.evaluate(() => window.fixture.socket.open());
    await page.waitForFunction(n => window.fixture.frames.length === n, attempt);
    assert.equal(await page.evaluate(() => window.fixture.frames.at(-1).type), "phone_pair");
    await page.evaluate(() => window.fixture.socket.close());
  }
  await expect(page.locator(".pair-guide")).toBeVisible();
  assert.equal(await page.evaluate(() => window.fixture.connections), 2);
});

test("desktop storage rejection is visible and never treated as a successful pairing", async t => {
  const page = await open(t, { qr: true });
  await page.evaluate(() => {
    window.fixture.socket.open();
    window.fixture.socket.receive({ type: "pair_rejected", reason: "desktop_storage_failed" });
  });
  await expect(page.getByText(/电脑未保存配对信息/)).toBeVisible();
  assert.equal(await page.evaluate(() => window.fixture.connections), 1);
});

test("actual QR handshake persists only in IndexedDB and reload uses saved data", async t => {
  const page = await open(t, { qr: true });
  await page.evaluate(() => window.fixture.socket.open());
  await page.waitForFunction(() => window.fixture.frames[0]?.type === "phone_pair");
  await page.evaluate(async () => {
    const { encryptCipherFrame } = await import(location.origin + "/src/crypto.ts");
    const { creds, socket } = window.fixture;
    const pairCipher = await encryptCipherFrame({
      secret: new Uint8Array(32), roomId: creds.roomId, fromRole: "desktop", phoneId: "pairing", dir: "d2c",
      seq: 1, epoch: 0, noncePrefix: new Uint8Array(4), pairing: true,
      payload: { ...creds, relayProtocolVersion: 1 },
    });
    socket.receive({ type: "pair_ok", pairCipher, phoneId: creds.phoneId });
    socket.receive({ type: "peer_presence", desktopOnline: true });
  });
  await expect(page.locator(".chat")).toBeVisible();
  assert.equal(await page.evaluate(() => !JSON.stringify(localStorage).match(/phoneKeyB64|phoneAuthToken/)), true);
  await page.reload();
  await page.waitForFunction(() => !!window.fixture.socket);
  await page.evaluate(() => window.fixture.socket.open());
  await page.waitForFunction(() => window.fixture.frames[0]?.type === "phone_hello");
});

test("one mounted workspace survives folding, message rejection, edits before acknowledgement and large updates", async t => {
  const page = await connect(t);
  const composer = page.locator(".compose-box textarea");
  const send = page.getByRole("button", { name: "发送", exact: true });
  await composer.fill("第一条");
  await send.click();
  const ack = async (n, ok) => {
    await page.waitForFunction(n => window.fixture.frames.filter(m => m.type === "send_instruction").length >= n, n);
    await page.evaluate(async ([n, ok]) => {
      const { socket, frames } = window.fixture;
      const command = frames.filter(m => m.type === "send_instruction")[n - 1];
      await socket.payload({ type: "command_ack", commandId: command.commandId, ok, message: "未执行" });
    }, [n, ok]);
  };
  await ack(1, false);
  await expect(send).toBeEnabled();
  await expect(composer).toHaveValue("第一条");
  await send.click();
  await composer.fill("下一条");
  await ack(2, true);
  await expect(send).toBeEnabled();
  await expect(composer).toHaveValue("下一条");
  await page.locator(".tool-strip").getByRole("button", { name: "Diff", exact: true }).click();
  for (const [width, columns] of [[360, 1], [768, 3], [1024, 3], [600, 2], [360, 1], [844, 3], [1440, 3]]) {
    await page.setViewportSize({ width, height: width === 844 ? 390 : 830 });
    await expect(page.locator(".pane:visible")).toHaveCount(columns);
    await expect(page.locator(".diff-lines")).toBeVisible();
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
    await expect(composer).toHaveValue("下一条");
  }
  await page.locator(".tool-strip").getByRole("button", { name: "文件", exact: true }).click();
  await expect(page.locator(".pane:visible")).toHaveCount(4);
  assert.equal(await page.evaluate(() => window.fixture.connections), 1);
  await page.evaluate(async () => {
    const { socket, session } = window.fixture;
    await socket.payload({ ...session, seq: 2, blocks: [1, 2, 3].map(id => ({ type: "agent", id, content: "测".repeat(12000) })) });
    await socket.payload({ type: "delta", baseSeq: 2, seq: 3, upsertBlocks: [{ type: "agent", id: 4, content: "FINAL" }] });
  });
  await expect(page.getByText("FINAL")).toBeVisible();
  await expect(page.locator(".agent-message")).toHaveCount(4);
  await send.click();
  await ack(3, true);
  await expect(composer).toHaveValue("");
});

test("approval requires matching plan text and structured questions retain selections across layout changes", async t => {
  const page = await connect(t);
  await page.evaluate(async () => {
    const { socket } = window.fixture;
    await socket.payload({ type: "delta", baseSeq: 1, seq: 2, activeActionRequest: {
      kind: "plan_review", status: "pending", requestId: "p", planRevision: 2,
      artifactPaths: [], markdownPreview: "", markdownTruncated: false, identity: { requestId: "p" },
    } });
  });
  await expect(page.getByTestId("plan-review-capsule-approve")).toBeDisabled();
  await expect(page.getByTestId("plan-approve-button")).toHaveCount(0);
  await page.evaluate(async () => {
    const { socket } = window.fixture;
    const questionnaire = {
      revision: 1, purpose: "plan_interview", title: "选择", questions: [{
        id: "q", prompt: "哪一种", selectionMode: "single", required: true, maxSelections: 1,
        options: [{ id: "red", label: "红色" }, { id: "blue", label: "蓝色" }],
      }],
    };
    const identity = { requestId: "r", optionValues: [], questionnaire, status: "pending" };
    await socket.payload({ type: "delta", baseSeq: 2, seq: 3, activeActionRequest: {
      ...identity, identity, kind: "user_choice",
    } });
  });
  await page.getByText("红色").click();
  for (const width of [360, 768, 1024, 600, 360]) {
    await page.setViewportSize({ width, height: 850 });
    await expect(page.locator('input[value="red"]')).toBeChecked();
  }
  await page.getByText("确认并继续").click();
  await page.waitForFunction(() => window.fixture.frames.some(f => f.type === "user_choice_decision"));
  assert.deepEqual(await page.evaluate(() => window.fixture.frames.at(-1).answer.answers[0].selectedValues), ["red"]);
});

test("feedback revises only the displayed plan, with a separate explicit approval", async t => {
  const page = await connect(t);
  await page.setViewportSize({ width: 360, height: 750 });
  const show = (rev, seq) => page.evaluate(({ rev, seq }) => window.fixture.socket.payload({
    type: "delta", baseSeq: seq - 1, seq, activeActionRequest: {
      kind: "plan_review", status: "pending", requestId: "review-" + rev, planRevision: rev,
      artifactPaths: [], markdownPreview: "# 版本 " + rev, markdownTruncated: false,
      identity: { requestId: "review-" + rev, planRevision: rev, artifactHash: "version-" + rev },
    },
  }), { rev, seq });
  await show(2, 2);
  const dock = page.getByTestId("approval-dock-plan");
  const review = dock.getByTestId("plan-review-capsule-approve");
  const revise = dock.getByTestId("plan-adjust-submit");
  await expect(review).toBeEnabled();
  await dock.getByTestId("plan-adjust-open").click();
  await expect(revise).toBeDisabled();
  await dock.getByLabel("计划修改意见").fill("  先补充验收标准  ");
  await expect(review).toBeDisabled();
  await dock.getByText("查看计划").click();
  await expect(page.getByRole("heading", { name: "版本 2" })).toBeVisible();
  await page.getByRole("button", { name: "关闭右侧面板" }).click();
  await expect(review).toBeDisabled();
  await revise.click();
  const decision = async n => {
    await page.waitForFunction(n => window.fixture.frames.filter(m => m.type === "plan_review_decision").length === n, n);
    return page.evaluate(() => window.fixture.frames.findLast(m => m.type === "plan_review_decision"));
  };
  const first = await decision(1);
  assert.equal(first.decision, "revise");
  assert.equal(first.feedback, "先补充验收标准");
  assert.equal(first.identity.artifactHash, "version-2");
  await page.evaluate(commandId => window.fixture.socket.payload({ type: "command_ack", commandId, ok: true }), first.commandId);
  await show(3, 3);
  await expect(dock.getByLabel("计划修改意见")).toHaveCount(0);
  await review.click();
  const dialog = page.getByTestId("plan-approval-dialog");
  await expect(dialog.getByRole("heading", { name: "版本 3" })).toBeVisible();
  await show(4, 4);
  await expect(dialog).toHaveCount(0);
  await review.click();
  await expect(dialog.getByRole("heading", { name: "版本 4" })).toBeVisible();
  await dialog.getByText("稍后审阅").click();
  await expect(review).toBeFocused();
  await review.click();
  await dialog.getByTestId("plan-approve-button").click();
  const second = await decision(2);
  assert.equal(second.decision, "approve");
  assert.equal(second.identity.artifactHash, "version-4");
  assert.equal(second.feedback, undefined);
});

test("timeout retries only the original command and ordinary disconnects reconnect", async t => {
  const page = await connect(t);
  await page.evaluate(() => {
    const schedule = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 20_000 ? 120 : ms, ...args);
  });
  const composer = page.locator(".compose-box textarea");
  const send = page.getByRole("button", { name: "发送", exact: true });
  await composer.fill("请在同一个会话重试");
  await send.click();
  await expect(page.getByText(/未收到回执/)).toBeVisible();
  await expect(composer).toHaveValue("请在同一个会话重试");
  await send.click();
  await page.waitForFunction(() => window.fixture.frames.filter(m => m.type === "send_instruction").length === 2);
  const sent = await page.evaluate(() => window.fixture.frames.filter(m => m.type === "send_instruction"));
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(sent[0].target.sessionEpoch, "epoch-1");
  assert.deepEqual(sent[0].contextMentions, []);
  assert.deepEqual(sent[0].attachedFiles, []);
  await page.evaluate(() => window.fixture.socket.close(1006));
  await page.waitForFunction(() => window.fixture.connections === 2);
  await expect(composer).toHaveValue("请在同一个会话重试");
});

test("a session, global chat and a new epoch have separate drafts and project controls", async t => {
  const page = await connect(t);
  const composer = page.locator(".compose-box textarea");
  await composer.fill("项目草稿");
  await page.evaluate(async () => {
    const { socket, session } = window.fixture;
    const workspace = { global: true, path: "__MAIN_GLOBAL_CHAT__", name: "全局聊天", available: true };
    await socket.payload({ ...session, seq: 2, workspace, workspaces: [workspace, session.workspace], sessionTarget: {
      workspaceKey: workspace.path, sessionKey: workspace.path + ":1", sessionEpoch: "epoch-1",
    } });
  });
  await expect(composer).toHaveValue("");
  await expect(page.locator(".tool-strip").getByRole("button", { name: "文件", exact: true })).toHaveCount(0);
  await expect(page.getByTestId("workbench-surface-menu-button")).toHaveCount(0);
  await expect(page.locator(".sidebar").getByRole("img", { name: "MAIN" })).toBeVisible();
  const add = page.getByRole("button", { name: "附加文件", exact: true });
  await add.click();
  await expect(page.getByRole("button", { name: "添加图片" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "选择技能" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "引用项目文件" })).toHaveCount(0);
  await add.click();
  await composer.fill("聊天草稿");
  await page.getByRole("button", { name: "知识库", exact: true }).click();
  await expect(page.locator(".tools-pane")).toContainText("项目规范");
  await expect(page.locator(".tools-pane").getByRole("button", { name: "引用", exact: true })).toHaveCount(0);
  await page.evaluate(async () => {
    const { socket, session } = window.fixture;
    await socket.payload({ ...session, seq: 3, sessionTarget: { ...session.sessionTarget, sessionEpoch: "epoch-2" } });
  });
  await expect(composer).toHaveValue("");
  await page.evaluate(() => window.fixture.socket.payload({ ...window.fixture.session, seq: 4 }));
  await expect(composer).toHaveValue("项目草稿");
});

test("loading earlier messages preserves reading position and full text can be opened", async t => {
  const page = await connect(t);
  await page.evaluate(async () => {
    const { socket, session } = window.fixture;
    await socket.payload({ ...session, seq: 2, hasOlderBlocks: true, blocks: Array.from({ length: 25 }, (_, i) =>
      ({ type: "agent", id: i + 30, content: "当前消息 " + (i + 1), contentTruncated: i === 0 })) });
  });
  const visible = page.getByText("当前消息 1", { exact: true });
  await expect(visible).toBeVisible();
  await page.locator(".timeline").evaluate(async list => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    list.scrollTop = 0;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const previousY = (await visible.boundingBox()).y;
  await page.getByText("加载更早的消息").click();
  await expect(page.getByText("早期消息 1", { exact: true })).toHaveCount(1);
  await expect.poll(async () => Math.abs((await visible.boundingBox()).y - previousY)).toBeLessThan(3);
  await page.getByText("加载全文").click();
  await expect(page.getByText("完整消息")).toBeVisible();
  assert.equal(await page.evaluate(() => window.fixture.frames.find(m => m.action?.kind === "history").action.before), 30);
});

test("themes, narrow English layout, resizable columns and explicit unpairing", async t => {
  const page = await connect(t);
  const divider = page.getByRole("separator", { name: "项目栏宽度" });
  const initial = Number(await divider.getAttribute("aria-valuenow"));
  await divider.press("ArrowRight");
  await expect(divider).toHaveAttribute("aria-valuenow", String(initial + 12));
  await page.evaluate(() => window.fixture.socket.payload({ ...window.fixture.session, language: "en", seq: 2 }));
  for (const [theme, width] of [["light", 768], ["dark", 600], ["black", 320]]) {
    await page.setViewportSize({ width, height: 830 });
    if (width < 710) await page.getByRole("button", { name: "Projects", exact: true }).click();
    await page.getByRole("button", { name: "Connections" }).click();
    await page.getByLabel("Web theme").selectOption(theme);
    await page.getByRole("button", { name: "Close", exact: true }).click();
    if (width < 710) await page.getByRole("button", { name: "Collapse sidebar" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
  }
  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "Connections" }).click();
  page.once("dialog", dialog => dialog.accept());
  await page.getByText("Forget this device").click();
  await expect(page.getByText("未配对")).toBeVisible();
  assert.equal(await page.evaluate(async () => {
    const storage = await import(location.origin + "/src/storage.ts");
    return !!await storage.loadCredentials();
  }), false);
});

test("shared controls stay highlighted through send, running resync, queue and completion", async t => {
  const page = await connect(t);
  await page.setViewportSize({ width: 390, height: 844 });
  const input = page.getByTestId("composer-textarea");
  const tools = ["web-search-toggle", "subagent-preference-toggle", "auto-review-toggle"].map(
    id => page.getByTestId("composer-" + id));
  const selected = { webSearchEnabled: true, preferSubagents: true };
  const status = (seq, running) => page.evaluate(({ seq, running, selected }) => {
    const { socket, session } = window.fixture;
    Object.assign(session, {
      seq, isGenerating: running, agentStatus: running ? "running" : "idle", composerPreferences: selected,
      autoReview: { enabled: true, locked: running }, engineManual: { selected: "godot", paused: null },
    });
    return socket.payload(session);
  }, { seq, running, selected });
  const assertSelected = async () => {
    for (const tool of tools) await expect(tool).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("composer-engine-api-trigger")).toHaveAttribute("data-engine-preset", "godot");
  };
  await status(2, false);
  await assertSelected();
  for (const [index, mode] of ["send", "queue"].entries()) {
    await input.fill("第" + index + "条");
    await page.getByTestId("composer-" + mode + "-button").tap();
    await page.waitForFunction(mode => window.fixture.frames.some(m => m.type === "send_instruction" && m.mode === mode), mode);
    const cmd = await page.evaluate(() => window.fixture.frames.at(-1));
    assert.equal(cmd.webSearchEnabled, true);
    assert.equal(cmd.preferSubagents, true);
    if (index === 0) await status(3, true);
    await page.evaluate(commandId => window.fixture.socket.payload({ type: "command_ack", commandId, ok: true }), cmd.commandId);
    await expect(input).toHaveValue("");
    if (index === 1) await status(4, true);
    await assertSelected();
    await expect(tools[1]).toBeDisabled();
    await expect(tools[2]).toBeDisabled();
  }
  await page.evaluate(() => window.fixture.socket.payload({
    type: "delta", baseSeq: 4, seq: 5, isGenerating: false, agentStatus: "idle", autoReview: { enabled: true, locked: false },
  }));
  await expect(tools[1]).toBeEnabled();
  await assertSelected();
  await page.evaluate(() => window.fixture.socket.payload({
    type: "delta", baseSeq: 5, seq: 6, composerPreferences: { webSearchEnabled: false, preferSubagents: true },
  }));
  await expect(tools[0]).toHaveAttribute("aria-pressed", "false");
  await expect(tools[1]).toHaveAttribute("aria-pressed", "true");
});

test("search and collaboration stay selected when queued references clear, without blocking subsequent guidance", async t => {
  const page = await connect(t);
  const composer = page.locator(".compose-box textarea");
  await page.getByRole("button", { name: "联网搜索" }).click();
  await page.getByRole("button", { name: "子智能体偏好" }).click();
  await page.getByRole("button", { name: "附加文件" }).click();
  await page.getByRole("button", { name: "引用知识库" }).click();
  await expect(page.locator(".tools-pane").getByRole("button", { name: "引用", exact: true })).toHaveCount(1);
  await page.locator(".tools-pane").getByRole("button", { name: "引用", exact: true }).click();
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(page.getByLabel("移除知识库 项目规范")).toBeVisible();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
  await composer.fill("按项目规范实现");
  await page.evaluate(() => window.fixture.socket.payload({
    type: "delta", baseSeq: 1, seq: 2, isGenerating: true, canGuide: true,
    guidanceTarget: { sessionKey: "session-1", sessionEpoch: "epoch-1", turnId: "t1", runId: "run1", attemptId: "a" },
  }));
  await expect(page.getByRole("button", { name: "排队", exact: true })).toBeEnabled();
  await expect(page.getByTestId("composer-guidance-button")).toHaveCount(0);
  await page.getByRole("button", { name: "排队", exact: true }).click();
  await page.waitForFunction(() => window.fixture.frames.some(m => m.type === "send_instruction"));
  const cmd = await page.evaluate(() => window.fixture.frames.at(-1));
  assert.equal(cmd.mode, "queue");
  assert.equal(cmd.webSearchEnabled, true);
  assert.equal(cmd.preferSubagents, true);
  assert.deepEqual(cmd.knowledgeReferences, [{ kbId: "guides", indexRevision: "rev4" }]);
  await page.evaluate(commandId => window.fixture.socket.payload({
    type: "command_ack", commandId, ok: true,
  }), cmd.commandId);
  await expect(composer).toHaveValue("");
  await expect(page.getByLabel("移除知识库 项目规范")).toHaveCount(0);
  await composer.fill("补充边界条件");
  await expect(page.getByTestId("composer-guidance-button")).toBeEnabled();
  await page.evaluate(() => window.fixture.socket.payload({
    type: "delta", baseSeq: 2, seq: 3, isGenerating: false, canGuide: false, guidanceTarget: null,
  }));
  for (const name of ["联网搜索", "子智能体偏好"]) {
    const option = page.getByRole("button", { name, exact: true });
    await expect(option).toHaveAttribute("aria-pressed", "true");
    await option.click();
    await expect(option).toHaveAttribute("aria-pressed", "false");
  }
  await page.getByTestId("composer-send-button").click();
  await page.waitForFunction(() => window.fixture.frames.filter(m => m.type === "send_instruction").length === 2);
  const next = await page.evaluate(() => window.fixture.frames.at(-1));
  assert.equal(next.webSearchEnabled, false);
  assert.equal(next.preferSubagents, false);
});

test("failed phone persistence does not fall back to localStorage or report success", async t => {
  const page = await open(t, { qr: true });
  await page.evaluate(() => window.fixture.socket.open());
  await page.waitForFunction(() => window.fixture.frames[0]?.type === "phone_pair");
  await page.evaluate(async () => {
    IDBObjectStore.prototype.put = function() { this.transaction.abort(); };
    const { encryptCipherFrame } = await import(location.origin + "/src/crypto.ts");
    const { creds, socket } = window.fixture;
    const pairCipher = await encryptCipherFrame({
      secret: new Uint8Array(32), roomId: creds.roomId, fromRole: "desktop", phoneId: "pairing", dir: "d2c",
      seq: 1, epoch: 0, noncePrefix: new Uint8Array(4), pairing: true, payload: { ...creds, relayProtocolVersion: 1 },
    });
    socket.receive({ type: "pair_ok", pairCipher, phoneId: creds.phoneId });
  });
  await expect(page.getByText(/浏览器无法保存配对信息/)).toBeVisible();
  assert.equal(await page.evaluate(() => !!localStorage.getItem("main.remote.paired.v1")), false);
  await expect(page.locator(".chat")).toHaveCount(0);
});

test("icon-only workbench keeps accessible action names and a useful draft while folding", async t => {
  const page = await connect(t);
  await page.evaluate(async () => {
    const { socket, session } = window.fixture;
    await socket.payload({
      ...session, seq: 2,
      models: [{ id: "local", label: "qwen3.6-35b-a3b", active: true }],
      autoReview: { enabled: false, locked: false },
      usage: { profile: "local", historyTokens: 2048, contextLimit: 8192, api: null },
      workspaces: [session.workspace, { path: "__MAIN_GLOBAL_CHAT__", name: "全局聊天", available: true, global: true, recentSessions: [{id: 11, title: "应用图标设计"}] }],
      sessions: [
        { id: 1, title: "购物车数量下限", active: true },
        { id: 2, title: "订单排序规则", active: false },
        { id: 3, title: "商品列表分页", active: false },
      ],
      blocks: [
        { id: 1, type: "user", content: "购物车里的商品数量不能减到 0，请修复并补测试。" },
        ...Array.from({ length: 8 }, (_, i) => ({ id: 100 + i, type: "tool", toolName: "read_file",
          target: "src/cart-" + i + ".ts", toolStatus: "executed", message: "详细文件内容 " + i })),
        { id: 2, type: "tool", toolName: "编辑文件", toolStatus: "executed", diff: {
          path: "src/cart.ts", added: 1, removed: 1,
          lines: [
            { type: "unchanged", text: "function decrease(n) {" },
            { type: "removed", text: "  return n - 1;" },
            { type: "added", text: "  return Math.max(1, n - 1);" },
            { type: "unchanged", text: "}" },
          ],
        } },
        { id: 3, type: "tool", toolName: "运行测试", toolStatus: "succeeded", target: "npm test -- cart", message: "8 项测试通过" },
        { id: 4, type: "agent", turnId: "turn-a", content: "已将最小购买数量设为 **1 件**。连续点击减号时，数量保持为 1，购物车里的商品也会保留。" },
      ],
    });
  });
  await expect(page.getByText("已执行", { exact: true })).toBeVisible();
  await expect(page.locator(".activity-toggle")).toHaveCount(1);
  await expect(page.getByText("详细文件内容 1")).toBeHidden();
  const draft = "再检查一下直接输入负数的情况。";
  const composer = page.locator(".compose-box textarea");
  await composer.fill(draft);
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: width === 768 ? 880 : 844 });
    await expect(page.locator(".pane:visible")).toHaveCount(width >= 768 ? 2 : 1);
    await expect(composer).toHaveValue(draft);
    await expect(page.locator(".banner")).toHaveCount(0);
    const buttons = await page.locator(".tool-strip button, .manage button, .sidebar-bottom button, .compose-controls button")
      .evaluateAll(nodes => nodes.map(el => ({
        text: el.textContent, label: el.getAttribute("aria-label"), title: el.title, icon: !!el.querySelector("svg"),
        width: el.clientWidth, height: el.clientHeight,
      })));
    for (const button of buttons) {
      assert.ok(button.icon && button.label && button.label === button.title);
      assert.equal(button.text, "");
      if (button.width) assert.ok(button.width >= 44 && button.height >= 44);
    }
    if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) {
      await composer.blur();
      await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + width + ".png" });
    }
  }
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 768, height: 880 });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.locator(".turn-diff").click();
  await expect(page.locator(".pane:visible")).toHaveCount(3);
  await expect(page.locator(".diff-lines")).toBeVisible();
  await expect(page.getByTestId("composer-auto-review-toggle")).toBeInViewport();
  await expect(page.getByTestId("composer-send-button")).toBeInViewport();
  if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) {
    await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "inner-screen.png" });
  }
});

test("the MAIN menu stays usable by touch and keyboard across the drawer, narrow columns and full-screen Canvas", async t => {
  const page = await connect(t);
  const trigger = page.getByTestId("workbench-surface-menu-button");
  const sidebar = page.locator(".sidebar");
  const menu = page.getByRole("menu", { name: "工作台视图" });
  const chat = menu.getByRole("menuitemradio", { name: "MAIN", exact: true });
  const canvas = menu.getByRole("menuitemradio", { name: "MAIN Canvas" });
  const draft = page.getByTestId("composer-textarea");
  await draft.fill("切换后保留");
  await page.setViewportSize({ width: 320, height: 620 });
  await page.getByRole("button", { name: "项目", exact: true }).tap();
  await expect(trigger).toHaveText("AIN");
  await expect(trigger.locator(".canvas-surface-mark")).toHaveCSS("height", "34px");
  await expect(trigger.locator("svg")).toHaveAttribute("viewBox", "194 205 130 117");
  await expect(sidebar.getByRole("button", { name: "Canvas", exact: true })).toHaveCount(0);
  await trigger.tap();
  await expect(chat).toHaveAttribute("aria-checked", "true");
  await expect(menu).toBeInViewport({ ratio: 1 });
  for (const item of [trigger, chat, canvas]) {
    const box = await item.boundingBox();
    assert.ok(box.width >= 44 && box.height >= 44);
  }
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(sidebar).toBeVisible();
  await trigger.tap();
  await sidebar.locator(".sidebar-head").tap();
  await expect(menu).toHaveCount(0);
  await sidebar.getByRole("button", { name: "Orbit", exact: true }).tap();
  await trigger.tap();
  await chat.evaluate(el => el.blur());
  await canvas.tap();
  await expect(sidebar).toBeHidden();
  await expect(page.locator(".tools-pane")).toBeVisible();
  await expect(trigger).toHaveCount(1);
  await expect(trigger).toHaveText("");
  await expect(trigger.locator(".canvas-surface-mark")).toHaveCSS("height", "38px");
  await trigger.tap();
  await expect(canvas).toHaveAttribute("aria-checked", "true");
  await canvas.tap();
  await expect(page.locator(".tools-pane")).toBeVisible();
  await trigger.tap();
  await chat.tap();
  await expect(draft).toHaveValue("切换后保留");
  const projects = page.getByRole("button", { name: "项目", exact: true });
  await expect(projects).toBeFocused();
  await projects.tap();
  await trigger.tap();
  await canvas.tap();
  await page.setViewportSize({ width: 600, height: 340 });
  await projects.tap();
  await expect(page.locator(".tools-pane")).toBeHidden();
  await trigger.tap();
  await expect(canvas).toHaveAttribute("aria-checked", "true");
  await canvas.tap();
  await expect(page.locator(".tools-pane")).toBeVisible();
  await page.setViewportSize({ width: 710, height: 320 });
  await expect(sidebar).toBeVisible();
  await expect(sidebar.getByTestId("workbench-surface-menu-button")).toBeVisible();
  await trigger.press("ArrowDown");
  await expect(canvas).toBeFocused();
  assert.ok((await menu.boundingBox()).width > (await sidebar.boundingBox()).width);
  await expect(menu).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("ArrowUp");
  await expect(chat).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".tools-pane")).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(draft).toHaveValue("切换后保留");
  await expect(sidebar.getByRole("button", { name: "Orbit" })).toHaveAttribute("aria-expanded", "false");
  assert.equal(await page.evaluate(() => window.fixture.frames.filter(m => m.action?.kind === "canvas").length), 1);
});

test("narrow sidebar keeps long sessions scrollable and uses the shared motion-aware activity icon", async t => {
  const page = await connect(t);
  await page.setViewportSize({ width: 710, height: 320 });
  await page.evaluate(async () => {
    const { socket, session } = window.fixture;
    const workspace = { ...session.workspace, name: "Studio".repeat(40), pinned: true };
    const sessions = Array.from({ length: 24 }, (_, i) => ({
      id: i + 1, title: "Long session name".repeat(10) + i, active: i === 0, forkedFromId: 29,
    }));
    await socket.payload({ ...session, seq: 2, sessions, language: "en", workspace, isGenerating: true,
      workspaces: [workspace, { global: true, path: "__MAIN_GLOBAL_CHAT__", name: "Chats", available: true }] });
  });
  const sidebar = page.locator(".sidebar");
  const rotor = sidebar.getByTestId("sidebar-session-running-highlight");
  await expect(rotor).toBeVisible();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(rotor).toHaveCSS("animation-name", "none");
  await page.getByRole("separator", { name: "Sidebar width" }).press("ArrowLeft");
  await sidebar.getByRole("button", { name: "Session actions" }).tap();
  await expect(sidebar.getByRole("button", { name: "Delete session" })).toBeInViewport();
  const scroller = sidebar.locator(".sidebar-scroll");
  assert.equal(await scroller.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight), true);
  await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(sidebar.getByRole("button", { name: "Chats", exact: true })).toBeInViewport();
  await expect(sidebar.getByTestId("workbench-surface-menu-button")).toBeInViewport({ ratio: 1 });
  await expect(sidebar.getByRole("button", { name: "Settings" })).toBeInViewport({ ratio: 1 });
});

test("a save receipt advances the board revision without discarding new edits, and pinching does not drag a node", async t => {
  const page = await connect(t);
  await page.getByTestId("workbench-surface-menu-button").click();
  await page.getByRole("menuitemradio", { name: "MAIN Canvas" }).click();
  await page.waitForFunction(() => window.fixture.frames.some(m => m.action?.kind === "canvas"));
  await page.evaluate(() => {
    const { frames, socket } = window.fixture;
    return socket.payload({
      type: "workbench_result", commandId: frames.findLast(m => m.action?.kind === "canvas").commandId,
      ok: true, result: { kind: "canvas", boards: [] },
    });
  });
  await page.getByRole("button", { name: "新建画布" }).click();
  await page.getByRole("button", { name: "新建笔记" }).click();
  const note = page.getByLabel("笔记正文");
  const save = page.getByRole("button", { name: "保存", exact: true });
  await note.fill("第一版");
  await page.getByTestId("workbench-surface-menu-button").click();
  await page.getByRole("menuitemradio", { name: "MAIN", exact: true }).click();
  await expect(note).toBeHidden();
  await page.getByTestId("workbench-surface-menu-button").click();
  await page.getByRole("menuitemradio", { name: "MAIN Canvas" }).click();
  await expect(note).toHaveValue("第一版");
  await save.click();
  await page.waitForFunction(() => window.fixture.frames.some(m => m.action?.edit));
  await note.fill("第二版");
  const acknowledge = revision => page.evaluate(revision => {
    const { frames, socket } = window.fixture;
    const { commandId, action: { edit } } = frames.findLast(m => m.action?.edit);
    const board = { ...edit, id: "board-1", revision, edges: [] };
    return socket.payload({ type: "workbench_result", commandId, ok: true,
      result: { kind: "canvas", boards: [{ id: board.id, name: board.name }], board } });
  }, revision);
  await acknowledge(1);
  await expect(page.getByText(/后续修改尚未保存/)).toBeVisible();
  await expect(note).toHaveValue("第二版");
  await save.click();
  await page.waitForFunction(() => window.fixture.frames.filter(m => m.action?.edit).length === 2);
  const action = await page.evaluate(() => window.fixture.frames.findLast(m => m.action?.edit).action);
  assert.equal(action.id, "board-1");
  assert.equal(action.edit.revision, 1);
  assert.equal(action.edit.nodes[0].markdown, "第二版");
  await acknowledge(2);
  await expect(page.getByText("画布已保存")).toBeVisible();
  await expect(save).toBeDisabled();

  const board = page.locator(".rw-board");
  const cdp = await page.context().newCDPSession(page);
  await board.scrollIntoViewIfNeeded();
  const { x, y } = await board.boundingBox();
  const touch = (type, xs, height = 33) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: xs.map((offset, i) => ({ x: x + offset, y: y + height, id: i + 1 })),
  });
  await touch("touchStart", [45, 100]);
  await touch("touchMove", [28, 138]);
  await touch("touchEnd", []);
  await expect.poll(async () => Number(await page.getByLabel("缩放").inputValue())).toBeGreaterThan(1);
  await expect(save).toBeDisabled();
  const scroll = await board.evaluate(e => e.scrollLeft);
  await touch("touchStart", [50], 135);
  await touch("touchMove", [142], 135);
  await touch("touchEnd", []);
  assert.ok(scroll > 0);
  await expect.poll(() => board.evaluate(e => e.scrollLeft)).toBeLessThan(scroll);
  const node = page.locator(".rw-node");
  const position = await node.boundingBox();
  await page.mouse.move(position.x + 65, position.y + 24);
  await page.mouse.down();
  await page.mouse.move(position.x + 103, position.y + 42);
  await page.mouse.up();
  await expect(save).toBeEnabled();
  assert.ok((await node.boundingBox()).x > position.x + 25);
});

test("turn headers, subagent activity and saved plans follow desktop deltas on narrow screens", async t => {
  const page = await connect(t);
  const button = name => page.getByRole("button", { name, exact: true });
  const plan = page.locator(".chat-head").getByTestId("top-plan-panel-button");
  await expect(plan).toHaveCount(0);
  const turnId = "turn-a";
  const turnDisplay = { turnId, status: "executing", statusLabel: "正在执行", title: "构建并验证第一阶段",
    webSearchEnabled: true, collaborationPreferred: true, subagents: { created: 2, closed: 1, active: 1,
      recent: [{ name: "构建检查", label: "正在分析范围内证据", active: true }] } };
  const block = { type: "tool", id: 2, turnId, toolName: "read_file", target: "src/cart.ts", toolStatus: "executed" };
  await page.evaluate(({ turnDisplay, block }) => {
    const { socket, session } = window.fixture;
    return socket.payload({ ...session, seq: 2, blocks: [
      { type: "user", id: 1, turnId: block.turnId, content: "帮我构建并验证吧" }, { ...block, turnDisplay },
    ], usage: { profile: "local", historyTokens: 2000, contextLimit: 8192, api: null },
      autoReview: { enabled: false, locked: false },
      planArtifacts: [{ id: "v2", title: "构建计划", contentPreview: "检查依赖，再构建应用。", truncated: false }] });
  }, { turnDisplay, block });
  const notice = page.getByTestId("subagent-activity-notice");
  await expect(notice).toContainText("正在分析范围内证据");
  await expect(page.getByLabel("本轮已开启联网搜索")).toBeVisible();
  await button("联网搜索").click();
  await button("子智能体偏好").click();
  for (const [theme, width] of [["light", 390], ["dark", 360], ["black", 320]]) {
    await page.setViewportSize({ width, height: 740 });
    await button("项目").click();
    await button("连接与通知").click();
    await page.getByLabel("网页主题").selectOption(theme);
    await button("关闭").click();
    await button("收起侧栏").click();
    await expect(notice).toBeInViewport();
    await expect(page.getByTestId("composer-plan-toggle")).toHaveCount(0);
    await expect(page.locator(".composer").getByRole("button", { name: "计划", exact: true })).toHaveCount(0);
    await expect(plan.locator("span")).toBeInViewport();
    assert.ok(await page.locator(".chat-head, .timeline, .composer").evaluateAll(nodes =>
      nodes.every(el => el.scrollWidth <= el.clientWidth)));
    if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) {
      await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "agents-" + theme + ".png" });
    }
  }
  await plan.click();
  await expect(page.locator(".tools-pane")).toContainText("检查依赖，再构建应用。");
  await button("关闭右侧面板").click();
  await notice.getByRole("button").click();
  await page.waitForFunction(() => window.fixture.frames.some(m => m.action?.kind === "agents"));
  await page.evaluate(() => {
    const { frames, socket } = window.fixture;
    return socket.payload({ type: "workbench_result", commandId: frames.findLast(m => m.action?.kind === "agents").commandId,
      ok: true, result: { kind: "agents", agents: [
        { id: "b", turnId: "earlier", name: "较早", status: "failed" },
        { id: "a", turnId: "turn-a", name: "构建检查", status: "running", objective: "核对编译结果" },
      ] } });
  });
  await expect(page.locator(".rw-item").first().getByText("核对编译结果")).toBeVisible();
  await button("关闭右侧面板").click();
  const finished = { ...turnDisplay, status: "partial", statusLabel: "部分完成", elapsedSeconds: 45,
    subagents: { created: 2, active: 0, closed: 2, recent: [{ name: "构建检查", label: "失败", active: false }] } };
  await page.evaluate(({ block, finished }) => window.fixture.socket.payload({
    type: "delta", baseSeq: 2, seq: 3, upsertBlocks: [block,
      { type: "agent", turnId: block.turnId, id: 3, content: "检查未通过。", turnDisplay: finished }],
  }), { block, finished });
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText("已关闭 2");
  await expect(notice).toContainText("构建检查 · 失败");
  await expect(page.locator(".turn-header")).toContainText("部分完成45s");
  await expect(notice.locator(".activity-dot")).toHaveCount(0);
});

test("a rejected subagent stop remains visible until an explicit refresh", async t => {
  const page = await connect(t);
  await page.getByRole("button", { name: "子智能体", exact: true }).click();
  await page.waitForFunction(() => window.fixture.frames.some(m => m.action?.kind === "agents"));
  await page.evaluate(() => {
    const { frames, socket } = window.fixture;
    return socket.payload({ type: "workbench_result", commandId: frames.findLast(m => m.action?.kind === "agents").commandId,
      ok: true, result: { kind: "agents", agents: [{ id: "a", runId: "r", active: true, name: "检查构建", status: "running" }] } });
  });
  await page.getByText(/检查构建/).click();
  await page.locator(".rw-item").getByRole("button", { name: "停止" }).click();
  await page.waitForFunction(() => window.fixture.frames.some(m => m.action?.stopId === "a"));
  await page.evaluate(() => {
    const { frames, socket } = window.fixture;
    return socket.payload({ type: "workbench_result", commandId: frames.find(m => m.action?.stopId).commandId,
      ok: false, message: "子智能体已结束或状态已变化" });
  });
  await expect(page.locator(".rw-panel [role=alert]")).toHaveText("子智能体已结束或状态已变化");
  await expect(page.locator(".rw-item").getByRole("button", { name: "停止" })).toBeEnabled();
  assert.equal(await page.evaluate(() => window.fixture.frames.filter(m => m.action?.kind === "agents").length), 2);
});

test("real-time subagents panel renders live progress, ended reports with outline modal, and control actions", async t => {
  const page = await connect(t);
  const subagents = {
    runs: [
      {
        id: "sa-active",
        threadId: "session-1",
        parentTurnId: "turn-sa",
        parentRunId: "parent-1",
        runId: "child-1",
        name: "架构审查",
        role: "reviewer",
        objective: "核对协议兼容性与边界处理逻辑",
        status: "running",
        profile: "local",
        provider: "OMLX",
        model: "qwen",
        createdAt: 1700000000000,
        updatedAt: 1700000005000,
        startedAt: 1700000001000,
        findings: [],
        readPaths: ["src/lib/remoteControl/protocol.ts"],
        adoptedFindingRefs: [],
        activities: [{ id: "act-1", timestampMs: 1700000002000, status: "running", title: "读取协议", tool: "read_file", target: "protocol.ts" }],
        childEvidenceCount: 1,
        returnedCount: 0,
        deliveredCount: 0,
        adoptedCount: 0,
        adoptedFindingCount: 0,
      },
      {
        id: "sa-done",
        threadId: "session-1",
        parentTurnId: "turn-sa",
        parentRunId: "parent-1",
        runId: "child-2",
        name: "测试验证",
        role: "tester",
        objective: "运行单元测试并总结结果",
        status: "completed",
        profile: "local",
        provider: "OMLX",
        model: "qwen",
        createdAt: 1700000000000,
        updatedAt: 1700000010000,
        completedAt: 1700000010000,
        summary: "# 总览\n\n已检查核心链路。\n\n## 详细结论\n\n全部测试通过。",
        findings: [
          { ref: "F1", statement: "发现一：权限同步完整。", paths: ["src/store/remoteSessionHost.ts"], severity: "advisory" },
          { ref: "F2", statement: "发现二：报告大纲可用。", paths: ["remote-web/src/MarkdownView.tsx"], severity: "advisory" },
        ],
        readPaths: ["src/store/remoteSessionHost.ts", "remote-web/src/MarkdownView.tsx"],
        adoptedFindingRefs: ["F1"],
        activities: [{ id: "act-2", timestampMs: 1700000008000, status: "completed", title: "完成验证" }],
        childEvidenceCount: 2,
        returnedCount: 1,
        deliveredCount: 1,
        adoptedCount: 1,
        adoptedFindingCount: 1,
      },
    ],
    liveById: {
      "sa-active": {
        jobId: "sa-active",
        startedAt: 1700000001000,
        lastOutputAt: Date.now(),
        reasoningChars: 1280,
        answerChars: 240,
        tool: { name: "read_file", target: "src/lib/remoteControl/protocol.ts", startedAt: 1700000003000 },
        recentTools: [{ name: "grep_search", target: "src/store/remoteWorkbench.ts", startedAt: 1700000002000 }],
        completedToolCalls: 3,
        sourcePaths: ["src/lib/remoteControl/bridge.ts"],
        awaitingJoin: false,
      },
    },
    stageById: { "sa-active": "receiving" },
  };
  await page.evaluate(data => window.fixture.socket.payload({
    ...window.fixture.session, seq: 2, subagents: data,
  }), subagents);
  await page.getByTestId("top-agents-panel-button").click();
  await expect(page.getByTestId("subagents-panel")).toBeVisible();
  await expect(page.getByTestId("subagent-section-active")).toContainText("1");
  await expect(page.getByTestId("subagent-section-done")).toContainText("1");
  await expect(page.getByTestId("subagent-detail")).toContainText("read_file");
  const stop = page.getByTestId("stop-subagent-button");
  await expect(stop).toBeVisible();
  await expect(stop.locator("svg")).toBeVisible();
  await stop.tap();
  await page.waitForFunction(() => window.fixture.frames.some(m => m.action?.kind === "agents" && m.action.stopId === "sa-active"));
  await page.setViewportSize({ width: 320, height: 740 });
  await page.evaluate(data => window.fixture.socket.payload({
    ...window.fixture.session, seq: 3, subagents: {
      ...data, runs: [...data.runs, { ...data.runs[0], id: "sa-other", runId: "child-3", name: "独立检查" }],
    },
  }), subagents);
  const stopAll = page.getByTestId("stop-all-subagents-button");
  await expect(stopAll).toBeInViewport();
  await expect(stopAll.locator("svg")).toBeVisible();
  await stopAll.tap();
  await page.waitForFunction(() => window.fixture.frames.some(m => m.action?.kind === "agents" && m.action.stopAll === true));
  await page.getByTestId("clear-ended-subagents-button").click();
  await page.waitForFunction(() => window.fixture.frames.some(m => m.action?.kind === "agents" && m.action.clearEnded === true));
  for (const [theme, width] of [["light", 390], ["dark", 360], ["black", 320]]) {
    await page.setViewportSize({ width, height: 740 });
    await page.evaluate(mode => {
      const key = "main.remote.theme.v3";
      localStorage.setItem(key, JSON.stringify({ mode }));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    }, theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const target = await stopAll.boundingBox();
    assert.ok(target && target.width >= 44 && target.height >= 44);
    await page.getByTestId("subagent-list-item-sa-done").click();
    await expect(page.getByTestId("subagent-detail")).toContainText("F1");
    await page.getByRole("button", { name: "原文" }).click();
    await expect(page.getByTestId("subagent-detail")).toContainText("全部测试通过");
    await expect(page.getByTestId("subagent-outline")).toBeVisible();
    if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) {
      await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "sa-panel-" + theme + ".png" });
    }
    await page.getByTestId("subagent-expand").click();
    await expect(page.locator("dialog.document-reader")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog.document-reader")).toBeHidden();
    await page.getByRole("button", { name: "发现 2" }).click();
  }
});

test("mobile Files renders typed previews, safe source, and versioned windows across themes", async t => {
  const page = await connect(t);
  const panel = page.locator(".file-pane");
  const button = name => page.getByRole("button", { name, exact: true });
  const external = [];
  await page.route("https://preview.invalid/**", route => { external.push(route.request().url()); return route.abort(); });
  await page.evaluate(() => {
    window.fixture.previews = {
      "config.jsonc": { text: '{ // hello\n "port":123,}' },
      "report.md": { text: "# 项目报告\n![远程图片](https://preview.invalid/tracker)" },
      "data.csv": { text: '文件,状态\n"a,b",通过\n"c,d",待确认' },
      "config.ts": { text: "const value = '<script>window.ran = true</script>';", total: 8, nextLine: 2 },
      "app.icns": { text: "", image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lIsAAAAASUVORK5CYII=" },
      "vector.svg": { text: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><image href="https://preview.invalid/pixel"/><script>window.ran = true</script></svg>' },
      "broken.png": { text: "", image: "https://preview.invalid/wrong" },
      "a.zip": { text: "" },
      "long.json": { text: '{"a":"', nextChar: 6 },
    };
  });
  for (const [theme, width] of [["light", 390], ["dark", 340], ["black", 320]]) {
    await page.setViewportSize({ width, height: 810 });
    await button("项目").click();
    await button("连接与通知").click();
    await page.getByLabel("网页主题").selectOption(theme);
    await button("关闭").click();
    await button("收起侧栏").click();
    await button("文件").click();
    await button("data.csv").click();
    await expect(panel.getByRole("cell", { name: "a,b" })).toBeVisible();
    assert.ok(await panel.locator(".rw-panel").evaluate(el => el.scrollWidth <= el.clientWidth));
    if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) {
      await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "files-" + theme + ".png" });
    }
    await button("原文").click();
    await expect(panel.locator("pre")).toContainText('"a,b",通过');
    await button("根目录").click();
    await expect(button("data.csv")).toBeVisible();
    await button("关闭文件面板").click();
  }
  await button("文件").click();
  await button("report.md").click();
  await expect(panel.getByRole("heading", { name: "项目报告" })).toBeVisible();
  await button("根目录").click();
  await button("config.jsonc").click();
  await expect(panel.locator("pre")).toHaveText('{\n  "port": 123\n}');
  await button("原文").click();
  await expect(panel.locator("pre")).toContainText("// hello");
  for (const [name, size] of [["app.icns", 1], ["vector.svg", 32]]) {
    await button("根目录").click();
    await button(name).click();
    await expect(panel.getByRole("img", { name })).toHaveJSProperty("naturalWidth", size);
  }
  await button("根目录").click();
  await button("broken.png").click();
  await expect(panel.getByRole("alert")).toHaveText("无法解码图片");
  await button("根目录").click();
  await button("a.zip").click();
  await expect(panel).toContainText("无法在网页内预览");
  await button("根目录").click();
  await button("long.json").click();
  await expect(panel.locator("pre")).toHaveText('{"a":"');
  await page.evaluate(() => { window.fixture.previews["long.json"] = { text: 'value"}' }; });
  await button("下一段").click();
  await expect(panel.locator("pre")).toHaveText('value"}');
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "预览" })).toHaveCount(0);
  await button("根目录").click();
  await button("config.ts").click();
  await expect(panel.locator(".token.keyword").first()).toHaveText("const");
  await button("下一段").click();
  await expect.poll(() => page.evaluate(() => window.fixture.frames.at(-1).action)).toEqual({
    kind: "read", path: "config.ts", line: 2, version: "r1",
  });
  assert.equal(await page.evaluate(() => window.ran), undefined);
  assert.deepEqual(external, []);
});

test("side panels start closed, toggle independently, close on narrow screens and stay closed when unfolded", async t => {
  const page = await connect(t);
  const button = name => page.getByRole("button", { name, exact: true });
  const resize = width => page.setViewportSize({ width, height: 834 });
  const tools = page.locator(".tools-pane");
  const files = page.locator(".file-pane");
  const draft = page.locator(".compose-box textarea");
  await draft.fill("保留这段草稿");
  await expect(tools).toBeHidden();
  await expect(files).toBeHidden();
  assert.equal(await page.evaluate(() => window.fixture.frames.some(f => f.type === "workbench")), false);
  await button("Diff").click();
  await expect(tools).toBeVisible();
  await button("Diff").click();
  await expect(tools).toBeHidden();
  await button("文件").click();
  await button("关闭文件面板").click();
  await expect(tools).toBeHidden();
  await resize(1440);
  await button("Diff").click();
  await button("文件").click();
  await expect(page.locator(".pane:visible")).toHaveCount(4);
  await button("关闭右侧面板").click();
  await expect(tools).toBeHidden();
  await expect(files).toBeVisible();
  await button("文件").click();
  await expect(page.locator(".pane:visible")).toHaveCount(2);
  await button("Diff").click();
  await page.keyboard.press("Escape");
  await expect(tools).toBeHidden();
  await resize(390);
  await button("Diff").click();
  await expect(draft).toBeHidden();
  await button("关闭右侧面板").click();
  await expect(draft).toBeVisible();
  await button("项目").click();
  await button("知识库").click();
  await expect(tools).toBeVisible();
  await button("关闭右侧面板").click();
  for (const width of [320, 360, 390, 548, 600, 710, 768, 1024, 1440]) {
    await resize(width);
    await expect(tools).toBeHidden();
    await expect(files).toBeHidden();
    await expect(draft).toHaveValue("保留这段草稿");
    await expect(draft).toBeVisible();
    assert.ok(await page.locator(".chat-head").evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await button("Diff").click();
  await page.locator(".tools-pane").getByRole("button", { name: "专注" }).click();
  await expect(page.locator(".pane:visible")).toHaveCount(1);
  await button("关闭右侧面板").click();
  await expect(draft).toBeVisible();
  await expect(page.locator(".sidebar")).toBeVisible();
  assert.equal(await page.evaluate(() => window.fixture.connections), 1);
});

test("the shield uses the selected session and confirmed host state, pending actions require their own decisions", async t => {
  const page = await connect(t);
  const shield = page.getByTestId("composer-auto-review-toggle");
  await expect(shield).toBeDisabled(); // old desktop, no toggle in snapshot
  await page.evaluate(() => window.fixture.socket.payload({
    type: "delta", baseSeq: 1, seq: 2, autoReview: { enabled: false, locked: false },
  }));
  await expect(shield).toBeEnabled();
  const auto = page.getByTestId("composer-permissions-auto");
  await shield.click();
  await expect(page.getByTestId("composer-permissions-full")).toBeEnabled();
  assert.ok(!await page.evaluate(() => window.fixture.frames.some(f => f.type === "set_auto_review")));
  page.once("dialog", dialog => dialog.dismiss());
  await auto.click();
  assert.ok(!await page.evaluate(() => window.fixture.frames.some(f => f.type === "set_auto_review")));
  await shield.click();
  page.once("dialog", dialog => dialog.accept());
  await auto.click();
  await page.waitForFunction(() => window.fixture.frames.some(f => f.type === "set_auto_review"));
  await expect(shield).toHaveAttribute("aria-pressed", "false");
  const command = await page.evaluate(() => window.fixture.frames.find(f => f.type === "set_auto_review"));
  assert.equal(command.enabled, true);
  assert.equal(command.confirmed, true);
  assert.deepEqual(command.target, await page.evaluate(() => window.fixture.session.sessionTarget));
  const identity = { sessionKey: "session-1", sessionEpoch: "epoch-1", requestId: "approval", taskId: 3, turnId: "t", runId: "r" };
  await page.evaluate(async ({ command, identity }) => {
    const { socket, session } = window.fixture;
    await socket.payload({ type: "command_ack", commandId: command.commandId, ok: true });
    await socket.payload({ ...session, seq: 3, autoReview: { enabled: true, locked: true },
      blocks: session.blocks.map(b => ({ ...b, turnId: "t" })),
      activeActionRequest: { kind: "tool_permission", status: "pending", toolName: "edit_file",
        requestId: "approval", risk: "write", target: "cart.ts", requiresPerCallOnly: false, identity },
    });
  }, { command, identity });
  await expect(shield).toHaveAttribute("aria-pressed", "true");
  await expect(shield).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  const once = page.getByTestId("execution-capsule-tool-approve-once");
  const accept = page.getByTestId("execution-capsule-tool-approve-session");
  await expect(once).toBeVisible();
  const scope = page.getByTestId("capsule-auto-review");
  await expect(scope).not.toBeChecked();
  await expect(accept).toHaveCount(0);
  await scope.check();
  await expect(once).toHaveCount(0);
  await expect(accept).toBeVisible();
  assert.equal(await page.evaluate(() => window.fixture.frames.some(f => f.type === "tool_permission_decision")), false);
  await expect(accept).toBeInViewport();
  if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "approval.png" });
  await page.getByText("查看变更", { exact: true }).click();
  await expect(page.locator(".diff-lines")).toBeVisible();
  await page.getByRole("button", { name: "返回待确认的对话" }).click();
  await expect(accept).toBeEnabled();
  await accept.click();
  await page.waitForFunction(() => window.fixture.frames.some(f => f.type === "tool_permission_decision"));
  const decision = await page.evaluate(() => window.fixture.frames.find(f => f.type === "tool_permission_decision"));
  assert.deepEqual(decision.identity, identity);
  assert.equal(decision.decision, "allow_session");
  await page.evaluate(async ({ decision, identity }) => {
    const { socket } = window.fixture;
    await socket.payload({ type: "command_ack", commandId: decision.commandId, ok: true });
    await socket.payload({ type: "delta", baseSeq: 3, seq: 4, activeActionRequest: {
      kind: "tool_permission", status: "pending", toolName: "desktop_control", requestId: "other", risk: "desktop_control",
      target: "window", requiresPerCallOnly: true, identity: { ...identity, requestId: "other" },
    } });
  }, { decision, identity });
  await expect(accept).toHaveCount(0);
  await expect(once).toBeEnabled();
});

test("execution consent on a paused run reaches the phone and resumes by identity", async t => {
  const page = await connect(t);
  await page.setViewportSize({ width: 360, height: 800 });
  const identity = await page.evaluate(async () => {
    const { socket, session } = window.fixture;
    const identity = { ...session.sessionTarget, requestId: "pause", turnId: "t", runId: "r" };
    await socket.payload({ type: "delta", baseSeq: 1, seq: 2, pendingRunDecision: {
      kind: "run_decision", status: "pending", decisionKind: "execution_consent", reason: "实施变更", identity, options: [],
    } });
    return identity;
  });
  await expect(page.getByRole("button", { name: "直接执行本轮" })).toBeVisible();
  await page.getByTestId("capsule-auto-review").check();
  assert.equal(await page.evaluate(() => window.fixture.frames.some(f => f.type === "resolve_run_decision")), false);
  await page.getByRole("button", { name: "开启自动审查并执行" }).click();
  await page.waitForFunction(() => window.fixture.frames.some(f => f.type === "resolve_run_decision"));
  const cmd = await page.evaluate(() => window.fixture.frames.find(f => f.type === "resolve_run_decision"));
  assert.deepEqual(cmd.identity, identity);
  assert.equal(cmd.choice, "approve_thread");
});

test("a transcript file link opens the intended file and the panel resets on a new owner", async t => {
  const page = await connect(t);
  await page.evaluate(async () => {
    const { socket, session } = window.fixture;
    await socket.payload({ ...session, seq: 2, capabilities: ["files", "git", "library"],
      blocks: [{ id: 1, type: "user", content: "检查 src/cart.ts" }] });
  });
  await page.locator(".timeline .message-file").first().click();
  await expect(page.locator(".file-pane pre")).toHaveText("export const total = 1;");
  assert.deepEqual(await page.evaluate(() => window.fixture.frames.filter(f => f.action?.kind === "read").map(f => f.action.path)),
    ["src/cart.ts"]);
  await page.evaluate(() => {
    const { session, socket } = window.fixture;
    return socket.payload({ ...session, seq: 3, sessionTarget: { ...session.sessionTarget, sessionEpoch: "next" } });
  });
  await expect(page.locator(".file-pane")).toBeHidden();
  await expect(page.locator(".file-pane pre")).toHaveCount(0);
  assert.equal(await page.evaluate(() => window.fixture.frames.filter(f => f.action?.kind === "read").length), 1);
});

test("phone Tasks update live outside activity, stay above the final reply and fold independently", async t => {
  const page = await connect(t);
  const card = page.getByTestId("turn-task-progress-card");
  const toggle = card.getByTestId("turn-task-list-toggle");
  const items = card.getByTestId("turn-task-item");
  const activity = page.locator(".activity-toggle");
  const payload = message => page.evaluate(message => {
    const { socket, session } = window.fixture;
    return socket.payload(message.type === "snapshot" ? { ...session, ...message } : message);
  }, message);
  const capture = async label => {
    await expect(card).toBeInViewport();
    const column = await page.locator(".timeline .transcript").boundingBox();
    for (const row of [activity, card]) {
      const box = await row.boundingBox();
      assert(Math.abs(box.x - column.x) < 1 && Math.abs(box.width - column.width) < 1, label);
    }
    assert(await card.evaluate(el => [el, ...el.querySelectorAll('[data-testid="turn-task-item"],button')]
      .every(row => row.scrollWidth <= row.clientWidth + 1)));
    if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) {
      await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "tasks-" + label + ".png", animations: "disabled" });
    }
  };
  const resize = width => page.setViewportSize({ width, height: width === 768 ? 880 : 844 });
  const turnId = "cart-fix";
  const target = { sessionKey: "session-1", sessionEpoch: "epoch-1", turnId, runId: "run", attemptId: "a" };
  const tasks = [
    { id: "check", text: "检查购物车的数量校验逻辑", status: "completed" },
    { id: "fix", text: "限制商品数量，防止连续点击减号时数量变成负数", status: "pending" },
    { id: "test", text: "补充边界条件测试并验证结果", status: "pending" },
  ];
  const live = { turnId, tasks, currentPlanTaskId: "fix", turnStatus: "executing", isLive: true };
  const edit = { id: 12, turnId, type: "tool", toolName: "edit_file", target: "src/cart.ts" };
  const verify = { id: 13, turnId, type: "tool", toolName: "run_command", target: "npm test -- cart" };
  await resize(390);
  await expect(card).toHaveCount(0);
  await payload({
    type: "snapshot", seq: 2, isGenerating: true, canGuide: true, stopTarget: target, guidanceTarget: target,
    sessions: [{ id: 1, title: "购物车数量校验", active: true }],
    models: [{ id: "local", label: "qwen3.6-35b-a3b", active: true }],
    autoReview: { enabled: false, locked: false }, engineManual: { selected: null, paused: null },
    usage: { profile: "local", historyTokens: 2048, contextLimit: 8192, api: null },
    blocks: [
      { type: "user", id: 10, turnId, content: "购物车里的商品数量不能减到 0，请修复并补测试。" },
      { type: "tool", id: 11, turnId, toolName: "read_file", target: "src/cart.ts", toolStatus: "executed" },
      { ...edit, toolStatus: "running", taskProgress: live },
    ],
  });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toContainText("任务清单 · 已完成 1/3");
  await expect(items).toHaveCount(3);
  await expect(items.nth(1)).toHaveAttribute("data-task-status", "in_progress");
  await expect(items.nth(2)).toHaveAttribute("data-task-status", "pending");
  await expect(activity).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".turn-activity").getByTestId("turn-task-progress-card")).toHaveCount(0);
  await capture("live-390");

  // Checklist-only changes must refresh even if no new tool output arrived.
  await payload({ type: "delta", baseSeq: 2, seq: 3, upsertBlocks: [
    { ...edit, toolStatus: "running", taskProgress: {
      ...live, tasks: [tasks[0], tasks[1], { ...tasks[2], validationStatus: "user" }],
    } },
  ] });
  await expect(items.nth(2)).toContainText("待用户验证");

  // A new last block owns progress. The revised previous block no longer carries it.
  const applied = {
    ...edit, toolStatus: "executed", diff: { path: "src/cart.ts", added: 1, removed: 1, lines: [
      { type: "removed", text: "return n - 1;" },
      { type: "added", text: "return Math.max(1, n - 1);" },
    ] },
  };
  await payload({ type: "delta", baseSeq: 3, seq: 4, upsertBlocks: [
    applied, { ...verify, toolStatus: "running", taskProgress: {
      ...live, currentPlanTaskId: "test",
      tasks: [tasks[0], { ...tasks[1], status: "applied", validationStatus: "browser" }, tasks[2]],
    } },
  ] });
  await expect(card).toHaveCount(1);
  await expect(toggle).toContainText("任务清单 · 已完成 1/3");
  await expect(toggle).toContainText("已写入 1");
  await expect(toggle.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "1");
  await expect(card).not.toContainText("待用户验证");
  await expect(items.nth(1)).toContainText("自动验证");
  await expect(items.nth(2)).toHaveAttribute("data-task-status", "in_progress");
  await page.emulateMedia({ colorScheme: "dark" });
  await resize(768);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.locator(".turn-diff").click();
  await expect(page.locator(".pane:visible")).toHaveCount(3);
  await expect(page.locator(".diff-lines")).toBeVisible();
  await capture("live-768");
  await page.getByRole("button", { name: "关闭右侧面板" }).click();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await activity.click();
  await expect(activity).toHaveAttribute("aria-expanded", "true");
  await expect(items).toHaveCount(0);
  await activity.click();
  await resize(320);
  await expect(page.locator(".pane:visible")).toHaveCount(1);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(items).toHaveCount(3);
  await expect(activity).toHaveAttribute("aria-expanded", "false");

  await payload({ type: "delta", baseSeq: 4, seq: 5, upsertBlocks: [
    { ...verify, toolStatus: "running", taskProgress: {
      ...live, currentPlanTaskId: null,
      tasks: [tasks[0], { ...tasks[1], status: "partial", statusReason: "还有一个商品入口未处理" },
        { ...tasks[2], status: "needs_attention", statusReason: "等待复核" }],
    } },
  ] });
  await expect(toggle).toContainText("已完成 1/3");
  await expect(toggle).toContainText("部分完成 1 · 待处理 1");
  await expect(items.nth(1)).toHaveAttribute("data-task-status", "partial");
  await expect(items.nth(1)).toContainText("还有一个商品入口未处理");
  await expect(items.nth(2)).toHaveAttribute("data-task-status", "needs_attention");
  await expect(items.nth(2)).toContainText("等待复核");
  await capture("attention-320");

  const conclusion = "最小购买数量已限制为 1 件，购物车的 8 项测试全部通过。";
  await payload({ type: "delta", baseSeq: 5, seq: 6, isGenerating: false, canGuide: false,
    stopTarget: null, guidanceTarget: null, upsertBlocks: [
      { ...verify, toolStatus: "executed" },
      { id: 14, type: "agent", turnId, visibility: "assistant_final", content: conclusion, taskProgress: {
        turnId, tasks: tasks.map(task => ({ ...task, status: "completed" })),
        currentPlanTaskId: null, turnStatus: "completed", isLive: false,
      } },
    ],
  });
  const final = page.getByText(conclusion, { exact: true });
  await expect(final).toBeVisible();
  await expect(card).toHaveCount(1);
  await expect(toggle).toContainText("已完成 3/3 项任务");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(card).not.toContainText("自动验证");
  await expect(items.locator('[data-hex-status="completed"]')).toHaveCount(3);
  for (const width of [320, 390, 768]) {
    if (width === 390) await page.emulateMedia({ colorScheme: "light" });
    await resize(width);
    await expect(page.locator(".pane:visible")).toHaveCount(width === 768 ? 2 : 1);
    await expect(final).toBeInViewport();
    const [archive, checklist, answer] = await Promise.all([activity, card, final].map(row => row.boundingBox()));
    assert(archive.y + archive.height <= checklist.y + 1 && checklist.y + checklist.height <= answer.y + 1);
    await capture("done-" + width);
  }
  await toggle.click();
  await expect(items).toHaveCount(0);
  await expect(final).toBeVisible();
  await payload({ type: "delta", baseSeq: 6, seq: 7, upsertBlocks: [
    { id: 15, type: "user", turnId: "follow-up", content: "改了哪个文件？" },
    { id: 16, type: "agent", turnId: "follow-up", visibility: "assistant_final", content: "修改了 src/cart.ts。" },
  ] });
  await expect(page.locator(".agent-message")).toHaveCount(2);
  await expect(card).toHaveCount(1);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(items.first()).toContainText(tasks[0].text);
  assert.equal(await page.evaluate(() => window.fixture.connections), 1);
});

async function openCapsule(t) {
  const page = await connect(t);
  const get = id => page.getByTestId(id);
  const capsule = get("agent-explanation-capsule");
  const resize = width => page.setViewportSize({ width, height: width === 768 ? 880 : 844 });
  const capture = async (name, panel = capsule.locator(".agent-explanation-scroll-container")) => {
    await expect(panel).toBeInViewport({ ratio: 0.99 });
    assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await expect(get("composer-textarea")).toBeInViewport();
    if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) {
      await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "capsule-" + name + ".png", animations: "disabled" });
    }
  };
  let seq = 1;
  const publish = patch => page.evaluate(({ seq, patch }) => {
    const { socket, session } = window.fixture;
    return socket.payload(seq === 2 ? { ...session, seq, ...patch }
      : { type: "delta", seq, baseSeq: seq - 1, ...patch });
  }, { seq: ++seq, patch });

  const turnId = "fix-totals", runId = "cart-run";
  const target = { sessionKey: "session-1", sessionEpoch: "epoch-1", turnId, runId, attemptId: "a" };
  const tasks = [
    { id: "inspect", text: "检查金额计算逻辑", status: "completed" },
    { id: "fix", text: "修复小数金额的舍入误差", status: "in_progress" },
    { id: "verify", text: "验证订单和购物车总额一致", status: "pending" },
  ];
  const taskProgress = { turnId, tasks, turnStatus: "executing", isLive: true };
  const tool = { type: "tool", id: 22, turnId, toolName: "read_file", target: "src/cart.ts", toolStatus: "running" };
  const earlier = { key: "a", at: 1725000000000, content: "我先检查购物车与订单的计价逻辑。", historyOnly: true };
  const feedback = { key: "b", at: 1725000004000, content: "已找到舍入误差的来源。", streaming: true };
  const current = { turnId, runId, status: "executing", line: { title: "正在读取", target: tool.target },
    feedback, history: [earlier, feedback] };
  await resize(390);
  await expect(capsule).toHaveCount(0);
  await publish({
    isGenerating: true, canGuide: true, stopTarget: target, guidanceTarget: target, capsule: current,
    sessions: [{ id: 1, title: "购物车金额计算", active: true }],
    models: [{ id: "local", label: "qwen3.6-35b-a3b", active: true }],
    autoReview: { enabled: false, locked: false }, engineManual: { selected: null, paused: null },
    usage: { profile: "local", historyTokens: 2048, contextLimit: 8192, api: null },
    blocks: [
      { id: 21, type: "user", turnId, content: "购物车和订单的总额差了 1 分钱，请修复并补测试。" },
      { ...tool, taskProgress },
    ],
  });
  await expect(capsule).toHaveAttribute("data-turn-id", turnId);
  await expect(capsule).toHaveAttribute("data-run-id", runId);
  return { page, get, capsule, publish, capture, resize, current, target, tool, taskProgress };
}

test("phone Capsule prioritizes a Mac permission wait over folding and stale feedback without offering authorization", async t => {
  const { page, get, capsule, publish, current, resize, capture, tool, taskProgress } = await openCapsule(t);
  const button = name => page.getByRole("button", { name, exact: true });
  await get("capsule-collapse").click();
  await expect(get("capsule-expand")).toBeVisible();
  await publish({
    models: [{ id: "local", label: "本地模型", active: true }],
    upsertBlocks: [{ ...tool, toolName: "run_command", target: "构建项目", taskProgress }],
    capsule: { ...current, systemPermission: "documents" },
  });
  const notice = get("system-permission-notice");
  await expect(notice).toContainText("等待 Mac 授权");
  await expect(notice).toContainText("允许后自动继续");
  await expect(get("capsule-primary-feedback")).toHaveCount(0);
  await expect(capsule.getByTestId("execution-capsule-tool-approve-once")).toHaveCount(0);
  await expect(get("capsule-collapse")).toHaveCount(0);
  for (const [theme, width] of [["light", 390], ["dark", 360], ["black", 320]]) {
    await resize(width);
    await button("项目").click();
    await button("连接与通知").click();
    await page.getByLabel("网页主题").selectOption(theme);
    await button("关闭").click();
    await button("收起侧栏").click();
    await expect(notice).toBeInViewport({ ratio: 0.99 });
    await capture("permission-" + theme);
  }
  await publish({ capsule: current });
  await expect(notice).toHaveCount(0);
  await expect(get("capsule-expand")).toBeVisible();
  await get("capsule-expand").click();
  await expect(get("capsule-primary-feedback")).toContainText(current.feedback.content);
});

test("phone Capsule shows live feedback history, latest tool and task changes across folds", async t => {
  const { page, get, capsule, publish, capture, resize, current, tool, taskProgress } = await openCapsule(t);
  const primary = get("capsule-primary-feedback");
  const secondary = get("capsule-secondary-activity");
  await expect(primary).toHaveText(current.feedback.content);
  await expect(secondary).toContainText("正在读取 src/cart.ts");
  await expect(capsule).not.toContainText(current.history[0].content);
  await capture("live-390");

  await get("capsule-history-toggle").click();
  const history = get("effective-progress-popover");
  const rows = history.getByTestId("capsule-feedback-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText(current.history[0].content);
  await expect(rows.last()).toHaveAttribute("data-streaming", "true");
  const feedback = { ...current.feedback, content: "已找到舍入误差的来源，正在补充回归测试。", streaming: false };
  const next = { ...current, status: "validating", line: { title: "正在运行测试", target: "npm test -- cart" },
    feedback, history: [current.history[0], feedback] };
  const verify = { ...tool, id: 24, toolName: "run_command", target: next.line.target };
  await publish({ capsule: next, upsertBlocks: [
    { ...tool, toolStatus: "executed" },
    { ...tool, id: 23, toolName: "edit_file", toolStatus: "executed", diff: {
      path: tool.target, added: 1, removed: 1, lines: [
        { type: "removed", text: "return price * 100;" },
        { type: "added", text: "return Math.round(price * 100);" },
      ],
    } },
    { ...verify, taskProgress },
  ] });
  await expect(primary).toHaveText(feedback.content);
  await expect(secondary).toContainText(next.line.target);
  await expect(secondary).not.toContainText(tool.target);
  await expect(rows).toHaveCount(2);
  await expect(rows.last()).toContainText(feedback.content);
  await expect(rows.last()).not.toHaveAttribute("data-streaming", "true");
  await expect(history).not.toContainText(next.line.target);
  await capture("history-390", history);
  await page.getByRole("button", { name: "关闭模型反馈历史" }).click();
  await expect(history).toBeHidden();

  await page.emulateMedia({ colorScheme: "dark" });
  await resize(768);
  await expect(page.locator(".sidebar")).toBeVisible();
  await page.getByRole("button", { name: "Diff", exact: true }).click();
  await expect(page.locator(".pane:visible")).toHaveCount(3);
  await expect(page.locator(".diff-lines")).toBeVisible();
  await expect(get("capsule-tasks-toggle")).toHaveCount(0);
  await expect(get("tasks-progress-popover")).toHaveCount(0);
  const tracking = get("turn-task-progress-card").last();
  const task = id => tracking.getByTestId("turn-task-item").filter({ hasText: taskProgress.tasks.find(t => t.id === id).text });
  await expect(tracking.getByTestId("turn-task-item")).toHaveCount(3);
  await expect(task("fix")).toHaveAttribute("data-task-status", "in_progress");
  const [inspect, fix, check] = taskProgress.tasks;
  await publish({ upsertBlocks: [{ ...verify, taskProgress: { ...taskProgress, currentPlanTaskId: check.id,
    tasks: [inspect, { ...fix, status: "applied" }, { ...check, status: "in_progress" }],
  } }] });
  await expect(task("fix")).toHaveAttribute("data-task-status", "applied");
  await expect(task("verify")).toHaveAttribute("data-task-status", "in_progress");
  await expect(get("execution-capsule-current-plan-task")).toHaveCount(0);
  await expect(task("verify")).toContainText(check.text);
  await capture("timeline-tasks-768", tracking);
  await page.getByRole("button", { name: "关闭右侧面板" }).click();
  await get("capsule-collapse").click();
  await expect(capsule).toHaveClass(/collapsed-ring/);
  await resize(320);
  await expect(page.locator(".pane:visible")).toHaveCount(1);
  await expect(primary).toBeHidden();
  await capture("folded-320", get("capsule-expand"));
  await get("capsule-expand").click();
  await expect(secondary).toContainText(next.line.target);
  await expect(primary).toHaveText(feedback.content);
  await capture("restored-320");
  assert.equal(await page.evaluate(() => window.fixture.connections), 1);
});

test("phone verification offers one Stop and submits the chosen outcome for that request", async t => {
  const { page, get, current, publish, target, resize } = await openCapsule(t);
  await resize(320);
  const identity = {
    sessionKey: target.sessionKey, turnId: current.turnId, runId: current.runId,
    requestId: "verify", status: "pending", optionValues: ["recheck", "continue", "stop"],
    executionBlocker: { sessionEpoch: target.sessionEpoch }, allowCustomReply: false,
  };
  await publish({ activeActionRequest: {
    ...identity, identity, kind: "user_choice", title: "自动验收尚未完成",
    verification: { verified: "已写入文件。", pending: "等待验收。", next: "选择保留修改并结束" },
  } });
  const dock = get("approval-dock-choice");
  const stop = dock.getByRole("button", { name: "选择结束方式" });
  await expect(dock.locator("[data-action=stop]")).toHaveCount(1);
  await expect(dock).not.toContainText("保留修改并结束");
  await stop.tap();
  const dialog = page.getByRole("dialog", { name: "选择结束方式" });
  await expect(get("capsule-confirm-stop")).toBeDisabled();
  await expect(dialog.getByRole("radio", { name: "保留修改并结束" })).not.toBeChecked();
  await dialog.getByRole("radio", { name: "取消本轮" }).check();
  await expect(get("capsule-confirm-stop")).toHaveAccessibleName("取消本轮");
  await get("capsule-confirm-stop").tap();
  await page.waitForFunction(() => window.fixture.frames.some(f => f.type === "user_choice_decision"));
  const commands = await page.evaluate(() => window.fixture.frames.filter(f =>
    f.type === "user_choice_decision" || f.type === "stop_generation"));
  assert.equal(commands.length, 1);
  assert.equal(commands[0].optionValue, "stop");
  assert.deepEqual(commands[0].identity, identity);
});

test("touch approval scopes never carry over and the stop icon confirms the current turn only", async t => {
  const { page, get, capsule, publish, current, target, tool, resize } = await openCapsule(t);
  const ask = (requestId, epoch = target.sessionEpoch) => publish({
    capsule: { ...current, feedback: null, status: "awaiting_permission", line: { title: "等待审批" } },
    activeActionRequest: {
      kind: "tool_permission", status: "pending", toolName: "edit_file", requestId,
      risk: "workspace_write", target: "src/components/ChatArea.tsx", requiresPerCallOnly: false,
      identity: { sessionKey: target.sessionKey, sessionEpoch: epoch, turnId: current.turnId,
        runId: current.runId, taskId: tool.id, requestId },
    },
  });
  const actions = () => page.evaluate(() => window.fixture.frames.filter(f =>
    f.type === "tool_permission_decision" || f.type === "stop_generation"));
  const stop = get("execution-capsule-tool-cancel-turn");
  const confirm = get("capsule-confirm-stop");
  const dialog = page.getByRole("dialog", { name: "结束本轮" });
  const scope = get("capsule-auto-review");
  await resize(320);
  await ask("stale", "another-epoch");
  await expect(capsule).toHaveAttribute("data-request-id", "stale");
  await expect(stop).toHaveCount(0);
  await ask("one");
  await expect(stop).toHaveText("结束本轮");
  await expect(stop).toHaveAccessibleName("结束本轮");
  await expect(stop).toHaveAttribute("aria-haspopup", "dialog");
  await expect(stop).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(stop).toHaveCSS("border-radius", "8px");
  for (const width of [280, 320, 344, 390, 480, 535, 320]) {
    await resize(width);
    await expect(stop).toBeEnabled();
    assert.deepEqual(await capsule.evaluate(el => {
      const scroll = el.querySelector(".agent-explanation-scroll-container");
      const bar = el.querySelector(".capsule-actions");
      const items = Array.from(bar.querySelectorAll("button"), b => b.getBoundingClientRect());
      return {
        fits: [scroll, bar].every(n => n.scrollWidth <= n.clientWidth + 1),
        hit: items.length === 3 && items.every(r => r.width >= 44 && r.height >= 44),
        separated: items.every((a, i) => items.slice(i + 1).every(b =>
          a.right <= b.left || a.bottom <= b.top || b.right <= a.left || b.bottom <= a.top)),
      };
    }), { fits: true, hit: true, separated: true });
  }
  await scope.check();
  await expect(get("execution-capsule-tool-approve-session")).toBeEnabled();
  await stop.tap();
  await expect(dialog).toContainText("当前工具请求不会获批");
  await expect(confirm).toHaveText("结束本轮");
  await expect(confirm).toHaveCSS("border-radius", "8px");
  await dialog.getByText("返回").tap();
  await expect(stop).toBeFocused();
  await expect(scope).toBeChecked();
  await stop.tap();
  await page.touchscreen.tap(4, 4);
  await expect(dialog).toHaveCount(0);
  await stop.tap();
  await ask("two");
  await expect(capsule).toHaveAttribute("data-request-id", "two");
  await expect(dialog).toHaveCount(0);
  await expect(scope).not.toBeChecked();
  await stop.scrollIntoViewIfNeeded();
  if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "phone-320.png" });
  await stop.tap();
  await expect(confirm).toBeEnabled();
  if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "phone-stop.png" });
  assert.deepEqual(await actions(), []);
  await confirm.tap();
  await expect.poll(async () => (await actions()).length).toBe(1);
  const [sent] = await actions();
  assert.equal(sent.type, "stop_generation");
  assert.deepEqual(sent.target, target);
});

test("phone Capsule reopens on a new approval and clears prior feedback, tasks and dialogs between turns", async t => {
  const { page, get, capsule, publish, capture, current, target, tool, taskProgress } = await openCapsule(t);
  await get("capsule-collapse").click();
  await expect(get("capsule-expand")).toBeVisible();
  const identity = { sessionKey: target.sessionKey, sessionEpoch: target.sessionEpoch, requestId: "modify",
    turnId: current.turnId, runId: current.runId, taskId: 23 };
  await publish({
    capsule: { ...current, status: "awaiting_permission", line: { title: "等待审批", target: tool.target } },
    upsertBlocks: [{ ...tool, toolStatus: "executed" }, { ...tool, id: 23, toolName: "edit_file", toolStatus: "pending", taskProgress }],
    activeActionRequest: { kind: "tool_permission", status: "pending", toolName: "edit_file", requestId: identity.requestId,
      risk: "workspace_write", target: tool.target, requiresPerCallOnly: false, identity },
  });
  const once = get("execution-capsule-tool-approve-once");
  await expect(once).toBeEnabled();
  await expect(once).toBeInViewport();
  await expect(capsule).not.toHaveClass(/collapsed-ring/);
  await expect(capsule).toHaveAttribute("data-request-id", identity.requestId);
  await expect(get("capsule-expand")).toBeHidden();
  await expect(get("capsule-collapse")).toBeHidden();
  await capture("approval-390", get("approval-dock-tool"));
  await once.click();
  await page.waitForFunction(() => window.fixture.frames.some(f => f.type === "tool_permission_decision"));
  const decision = await page.evaluate(() => window.fixture.frames.find(f => f.type === "tool_permission_decision"));
  assert.deepEqual(decision.identity, identity);
  assert.equal(decision.decision, "allow_once");
  await page.evaluate(commandId => window.fixture.socket.payload({ type: "command_ack", commandId, ok: true }), decision.commandId);
  await publish({ activeActionRequest: null, capsule: current });
  await expect(once).toBeHidden();
  await expect(get("capsule-collapse")).toBeVisible();
  await get("capsule-history-toggle").click();
  await expect(get("capsule-feedback-history")).toBeVisible();

  const next = { ...target, turnId: "test-turn", runId: "test-run" };
  const run = { turnId: next.turnId, runId: next.runId, status: "validating", history: [],
    line: { title: "正在验证", target: "checkout.test.ts" } };
  const check = { id: "regression", text: "运行订单回归测试", status: "in_progress" };
  await publish({ capsule: run, stopTarget: next, guidanceTarget: next, upsertBlocks: [
    { ...tool, id: 23, toolName: "edit_file", toolStatus: "executed", taskProgress: { ...taskProgress, isLive: false } },
    { type: "user", id: 24, turnId: next.turnId, content: "再验证订单场景。" },
    { ...tool, id: 25, turnId: next.turnId, target: run.line.target,
      taskProgress: { turnId: next.turnId, tasks: [check], isLive: true } },
  ] });
  await expect(capsule).toHaveAttribute("data-turn-id", next.turnId);
  await expect(get("effective-progress-popover")).toBeHidden();
  await expect(get("capsule-primary-feedback")).toHaveCount(0);
  await expect(get("capsule-primary-status")).toContainText(run.line.target);
  await expect(get("capsule-tasks-toggle")).toHaveCount(0);
  const tracking = get("turn-task-progress-card").last();
  await expect(tracking.getByTestId("turn-task-item")).toHaveCount(1);
  await expect(tracking).toContainText(check.text);
  await expect(tracking).not.toContainText(taskProgress.tasks[0].text);
  await publish({ isGenerating: false, canGuide: false, stopTarget: null, guidanceTarget: null, capsule: null, upsertBlocks: [
    { ...tool, id: 25, turnId: next.turnId, target: run.line.target, toolStatus: "executed" },
    { id: 26, type: "agent", turnId: next.turnId, visibility: "assistant_final", content: "订单回归测试通过。",
      taskProgress: { turnId: next.turnId, tasks: [{ ...check, status: "completed" }], isLive: false, turnStatus: "completed" } },
  ] });
  await expect(page.getByText("订单回归测试通过。", { exact: true })).toBeVisible();
  await expect(get("tasks-progress-popover")).toHaveCount(0);
  await expect(capsule).toHaveCount(0);
  await expect(get("turn-task-progress-card").last()).toContainText(check.text);
  await expect(get("composer-send-button")).toBeInViewport();
});

test("phone Capsule keeps a focused answer visible when live status arrives under the keyboard", async t => {
  const { page, get, publish, current, target } = await openCapsule(t);
  // Simulate the remaining visual viewport on the outer display with the keyboard open.
  await page.setViewportSize({ width: 320, height: 320 });
  const identity = {
    sessionKey: target.sessionKey, turnId: target.turnId, runId: target.runId, requestId: "rounding",
    status: "pending", allowCustomReply: true, optionValues: Array.from({ length: 8 }, (_, i) => "方案 " + (i + 1)),
  };
  await publish({ capsule: null, activeActionRequest: {
    kind: "user_choice", requestId: identity.requestId, status: identity.status, identity,
    title: "选择舍入方式", question: "如何处理小数金额？",
    allowCustomReply: identity.allowCustomReply, optionValues: identity.optionValues,
  } });
  const answer = get("approval-dock-choice").locator("input");
  const draft = "以分为单位，订单汇总后统一舍入";
  await answer.click();
  await answer.fill(draft);
  await expect(answer).toBeInViewport({ ratio: .95 });

  const activity = {
    ...current, status: "awaiting_choice", feedback: undefined,
    line: { title: "正在等待你确认购物车和订单的金额舍入规则，确认后将同步修改两处计算逻辑并重新运行测试。" },
  };
  for (const capsule of [activity, null]) {
    await publish({ capsule });
    await expect(get("capsule-history-toggle")).toHaveCount(capsule ? 1 : 0);
    await expect(answer).toBeFocused();
    await expect(answer).toHaveValue(draft);
    await expect(answer).toBeInViewport({ ratio: .95 });
  }
});

test("switching the mobile top model sends set_active_model and follows confirmed desktop active model", async t => {
  const page = await connect(t);
  await page.evaluate(() => window.fixture.socket.payload({
    ...window.fixture.session,
    seq: 2,
    models: [
      { id: "local", label: "qwen-local", active: false },
      { id: "cloud:srv-1", label: "OpenAI · gpt-5", active: true },
    ],
  }));
  const select = page.getByLabel("模型");
  await expect(select).toHaveValue("cloud:srv-1");
  await select.selectOption("local");
  await page.waitForFunction(() => window.fixture.frames.some(m => m.type === "set_active_model"));
  const cmd = await page.evaluate(() => window.fixture.frames.findLast(m => m.type === "set_active_model"));
  assert.equal(cmd.modelId, "local");
  assert.deepEqual(cmd.target, await page.evaluate(() => window.fixture.session.sessionTarget));
  await page.evaluate(async commandId => {
    const { socket, session } = window.fixture;
    await socket.payload({
      ...session,
      seq: 3,
      models: [
        { id: "local", label: "qwen-local", active: true },
        { id: "cloud:srv-1", label: "OpenAI · gpt-5", active: false },
      ],
    });
    await socket.payload({ type: "command_ack", commandId, ok: true });
  }, cmd.commandId);
  await expect(select).toHaveValue("local");
});

test("mobile collaboration groups preview in place and require a matching deletion review", async t => {
  const page = await connect(t);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(async () => {
    const {socket,session} = window.fixture;
    window.fixture.handleCollaboration = true;
    session.sessions[0].title = "修复游戏存档";
    session.sessions[0].collaboration = { members: [
      {id:3,epoch:"m1",batchId:"b",startedAt:1700000000000,title:"修复背包保存",state:"applied"},
      {id:4,epoch:"m2",batchId:"b",startedAt:1700000000000,title:"修复音量保存",state:"review"},
      {id:5,epoch:"m3",batchId:"a",startedAt:1699000000000,title:"兼容旧存档",state:"applied"},
    ],archive:{turnId:"t2",state:"paused",applied:1,drafts:1,remaining:1} };
    await socket.payload({...session,seq:2});
  });
  const input = page.getByTestId("composer-textarea");
  await input.fill("我的补充指令");
  await expect(page.getByTestId("continue-collaboration")).toHaveCount(0);
  await expect(page.getByTestId("collaboration-notices")).toContainText("历史协作");
  await expect(page.getByTestId("collaboration-notices")).toContainText("1 份草稿");
  await page.getByRole("button",{name:"项目",exact:true}).click();
  await page.getByRole("button",{name:/3 个二级会话/}).click();
  await expect(page.getByText("兼容旧存档")).toHaveCount(0);
  await page.getByRole("button",{name:/更早的协作/}).click();
  await expect(page.getByText("兼容旧存档")).toBeVisible();
  if (process.env.MAIN_MOBILE_SHOTS) await page.screenshot({path:process.env.MAIN_MOBILE_SHOTS+"/mobile-sidebar.png"});
  await page.getByRole("button",{name:/修复音量保存/}).click();
  await expect(page.getByTestId("member-preview")).toContainText("等待核对");
  if (process.env.MAIN_MOBILE_SHOTS) await page.screenshot({path:process.env.MAIN_MOBILE_SHOTS+"/mobile-preview.png"});
  const box = await page.getByTestId("member-open").boundingBox();
  assert.ok(box.width > 75 && box.height < 55 && box.x + box.width < 390);
  await page.getByTestId("member-open").click();
  await expect(page.getByTestId("member-transcript")).toContainText("只读");
  await expect(page.getByTestId("member-transcript").locator("textarea,input")).toHaveCount(0);
  await page.getByRole("button",{name:"返回主会话"}).click();
  assert.equal(await page.evaluate(() => window.fixture.frames.some(m => m.type==="switch_session")),false);
  await expect(input).toHaveValue("我的补充指令");
  await page.getByRole("button",{name:"会话操作"}).click();
  await page.getByRole("button",{name:"查看删除范围"}).click();
  const confirm = page.getByRole("button",{name:"确认整组删除"});
  await expect(confirm).toBeDisabled();
  await page.getByRole("checkbox",{name:/永久删除/}).check();
  await confirm.click();
  await page.waitForFunction(() => window.fixture.frames.some(m => m.type === "delete_session"));
  const cmd = await page.evaluate(() => window.fixture.frames.find(m => m.type === "delete_session"));
  assert.equal(cmd.reviewId,"review-A");
  assert.equal(cmd.discardDrafts,true);
});

test("mobile theme is decoupled from host, migrates legacy host mode, and supports desktop preset palettes", async t => {
  const { createTsModuleLoader } = await import("../../tests/node/tsModuleLoader.mjs");
  const load = createTsModuleLoader();
  const {
    CLASSIC_ACCENT_KEYS,
    CLASSIC_ACCENT_SWATCHES,
    DARK_THEME_PRESETS,
    LIGHT_THEME_PRESETS,
    deriveThemePalette,
  } = load("src/lib/themePresets.ts");

  const page = await open(t, { legacy: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => {
    localStorage.removeItem("main.remote.theme.v3");
    localStorage.setItem("main.remote.theme.v2", "host");
  });
  await page.reload();
  await page.waitForFunction(() => !!window.fixture.socket);
  const hostAppearance = deriveThemePalette({
    effectiveMode: "light",
    lightTheme: { preset: "github-light", background: "#F6F8FA", foreground: "#1F2328", accent: "#0969DA" },
  });
  await page.evaluate(async appearance => {
    const { socket, session } = window.fixture;
    socket.open();
    socket.receive({ type: "hello_ok", protocolVersion: 1, roomEpoch: 1, desktopOnline: true });
    await socket.payload({
      ...session,
      seq: 2,
      language: "zh",
      appearance: {
        effectiveMode: appearance.effectiveMode,
        surfaces: appearance.surfaces,
        accentTokens: appearance.accentTokens,
      },
    });
  }, hostAppearance);
  await expect(page.locator(".chat")).toBeVisible();

  // Legacy "host" migrates to "system" and ignores host appearance (OS is dark here).
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("html")).toHaveAttribute("data-theme-preset", "default");
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute("content", "light dark");

  // ConnectionDialog no longer offers "跟随 MAIN".
  await page.getByRole("button", { name: "项目", exact: true }).click();
  await page.getByRole("button", { name: "连接与通知" }).click();
  await expect(page.getByRole("dialog")).not.toContainText("跟随 MAIN");
  await expect(page.getByRole("dialog").getByLabel("网页主题")).toHaveValue("system");
  await page.getByRole("button", { name: "关闭", exact: true }).click();

  // Open mobile Settings panel and verify all desktop presets and absence of host Theme row.
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const panel = page.getByTestId("mobile-theme-panel");
  await expect(panel).toBeVisible();
  await expect(page.locator(".rw-host-settings")).toBeVisible();
  await expect(page.locator(".rw-host-settings")).not.toContainText("Theme");
  for (const preset of LIGHT_THEME_PRESETS) {
    await expect(page.getByTestId(`mobile-theme-preset-light-${preset.id}`)).toBeVisible();
  }
  for (const preset of DARK_THEME_PRESETS) {
    await expect(page.getByTestId(`mobile-theme-preset-dark-${preset.id}`)).toBeVisible();
  }

  const assertTokens = async (expected) => {
    await expect.poll(async () => {
      return page.evaluate(() => {
        const style = document.documentElement.style;
        return {
          theme: document.documentElement.dataset.theme,
          preset: document.documentElement.dataset.themePreset,
          surface0: style.getPropertyValue("--surface-0").toUpperCase(),
          text: style.getPropertyValue("--surface-text").toUpperCase(),
          accent: style.getPropertyValue("--accent").toUpperCase(),
          contrast: style.getPropertyValue("--accent-contrast").toUpperCase(),
          themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute("content")?.toUpperCase(),
        };
      });
    }).toEqual({
      theme: expected.effectiveMode,
      preset: expected.preset,
      surface0: expected.surfaces.surface0.toUpperCase(),
      text: expected.surfaces.text.toUpperCase(),
      accent: expected.accentTokens.accent.toUpperCase(),
      contrast: expected.accentTokens.contrast.toUpperCase(),
      themeColor: expected.surfaces.surface0.toUpperCase(),
    });
  };

  // Select Light + Warm Paper.
  await page.getByTestId("mobile-theme-mode-light").click();
  await page.getByTestId("mobile-theme-preset-light-warm-paper").click();
  const warmPaper = LIGHT_THEME_PRESETS.find(p => p.id === "warm-paper");
  await assertTokens(deriveThemePalette({ effectiveMode: "light", lightTheme: { preset: warmPaper.id, ...warmPaper } }));
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute("content", "light");

  // Select Dark + Catppuccin Mocha.
  await page.getByTestId("mobile-theme-mode-dark").click();
  await page.getByTestId("mobile-theme-preset-dark-catppuccin").click();
  const mocha = DARK_THEME_PRESETS.find(p => p.id === "catppuccin");
  await assertTokens(deriveThemePalette({ effectiveMode: "dark", darkTheme: { preset: mocha.id, ...mocha } }));
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute("content", "dark");

  // Select Black + Tiffany Blue and verify all 7 swatches exist.
  await page.getByTestId("mobile-theme-mode-black").click();
  for (const key of CLASSIC_ACCENT_KEYS) {
    await expect(page.getByTestId(`mobile-theme-black-accent-${key}`)).toBeVisible();
  }
  await page.getByTestId("mobile-theme-black-accent-tiffanyBlue").click();
  await assertTokens(deriveThemePalette({
    effectiveMode: "black",
    blackTheme: { accent: CLASSIC_ACCENT_SWATCHES.tiffanyBlue.accent },
  }));

  // No horizontal overflow at 320px, 390px, 768px.
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true, `overflow at ${width}px`);
  }

  // Verify no themeMode mutation was sent to the host.
  const sentThemeMutation = await page.evaluate(() =>
    window.fixture.frames.some(m => m.action?.kind === "settings" && "themeMode" in m.action),
  );
  assert.equal(sentThemeMutation, false);

  // Switch to system mode and verify OS color scheme toggles between saved Warm Paper and Catppuccin Mocha.
  await page.getByTestId("mobile-theme-mode-system").click();
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute("content", "light dark");
  await page.emulateMedia({ colorScheme: "light" });
  await assertTokens(deriveThemePalette({ effectiveMode: "light", lightTheme: { preset: warmPaper.id, ...warmPaper } }));
  await page.emulateMedia({ colorScheme: "dark" });
  await assertTokens(deriveThemePalette({ effectiveMode: "dark", darkTheme: { preset: mocha.id, ...mocha } }));

  // Reload and verify v3 persistence survives.
  await page.reload();
  await page.waitForFunction(() => !!window.fixture.socket);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("main.remote.theme.v3") || "null"));
  assert.deepEqual(stored, {
    mode: "system",
    lightPreset: "warm-paper",
    darkPreset: "catppuccin",
    blackAccent: CLASSIC_ACCENT_SWATCHES.tiffanyBlue.accent.toUpperCase(),
  });
  await assertTokens(deriveThemePalette({ effectiveMode: "dark", darkTheme: { preset: mocha.id, ...mocha } }));
});
