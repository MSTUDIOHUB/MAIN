// Run with node --test remote-web/tests/composer.test.mjs. Set MAIN_REMOTE_TEST_WEBKIT=1 or MAIN_REMOTE_TEST_CHROME=1 to switch browsers.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect, webkit } from "@playwright/test";
import { createServer } from "vite";
import { createTsModuleLoader } from "../../tests/node/tsModuleLoader.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { estimateDraftTokens } = createTsModuleLoader()(root + "../src/lib/tokenEstimation.ts");
let browser, server;
before(async () => {
  // Keep the real Composer, draft store, theme and session ownership. Only replace the paired host.
  server = await createServer({
    root, mode: "test", server: { host: "127.0.0.1", port: 0, hmr: false }, logLevel: "error",
    plugins: [{
      name: "mount-composer", enforce: "pre",
      load(id) {
        if (id !== root + "src/main.tsx") return;
        return `
          import React from "react";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { Composer, useDrafts } from "./Composer";
          import { useTheme } from "./useTheme";
          import "./styles.css";
          window.commands = [];
          window.skillLoads = [];
          window.engineActions = [];
          const bindings = new Map();
          const binding = path => bindings.get(path) ?? { selected: null, paused: null };
          const presets = [
            { presetId:"unity6", name:"Unity 6", documentationVersion:"6000.0", releaseChannel:"lts", indexed:true },
            { presetId:"unity-6000.6", name:"Unity 6.6", documentationVersion:"6000.6", indexed:true },
            { presetId:"tuanjie-1.10", name:"团结引擎", documentationVersion:"1.10", indexed:false },
            { presetId:"ue6_verse", name:"UEFN / Verse", documentationVersion:"Rolling", indexed:false },
            { presetId:"godot", name:"Godot / GDScript", documentationVersion:"4.7", indexed:true },
          ];
          window.selectWorkspace = path => window.update({
            workspace:{path}, sessionTarget:{workspaceKey:path, sessionKey:"s", sessionEpoch:"current"},
            engineManual:binding(path),
          });
          async function request(action, path) {
            if (action.kind === "skillPicker") {
              window.skillLoads.push(path);
              if (window.delaySkills) await new Promise(resolve => window.releaseSkills = resolve);
              return { kind:"skillPicker", entries: [
                {name:"review", reference:"s:aaaaaaaa", description:"检查变更", sourceLabel:"Codex", manualOnly:true},
                {name:"review", reference:"s:bbbbbbbb", description:"检查场景", sourceLabel:"技能包", packageName:"Unity", manualOnly:false},
              ] };
            }
            if (action.kind === "engineManual") {
              window.engineActions.push({ path, ...action });
              if ("presetId" in action) {
                const next = action.presetId ? { selected:action.presetId, paused:null }
                  : { selected:null, paused:binding(path).selected };
                bindings.set(path, next);
                window.update({engineManual:next});
              }
              return {kind:"engineManual", ...binding(path), presets};
            }
            if (action.kind === "list") return {
              kind: "list", files: action.path === "." ? [{name:"src", directory:true}] : [{name:"cart.ts"}],
            };
            return { kind: "knowledge", entries: [
              {id:"kb1", name:"项目规范", enabled:true, indexRevision:"r1"},
              {id:"kb2", name:"未启用", enabled:false, indexRevision:"r1"},
            ] };
          }
          async function send(build) {
            window.commands.push(build("command"));
            if (window.delayReceipt) await new Promise(resolve => window.releaseReceipt = resolve);
            return window.noAck ? null : {ok:true};
          }
          function Demo(){
            window.theme = useTheme().setTheme;
            const [snapshot, set] = React.useState({
              workspace:{path:"/demo"}, sessions:[{id:1, active:true}], language:"zh", autoReview:{locked:false, enabled:false},
              usage:{profile:"local", historyTokens:2048, contextLimit:8192, api:null},
              sessionTarget:{workspaceKey:"/demo", sessionKey:"s", sessionEpoch:"current"},
              isGenerating:false, canGuide:false, guidanceTarget:null, stopTarget:null,
            });
            window.update = patch => set(s => ({...s, ...patch}));
            // A mirrored host receipt must be committed before the next keypress.
            // The optimistic label already matches, so its text cannot signal that commit.
            window.mirrorControls = controls => flushSync(() => window.update({reasoningControls: controls}));
            const drafts = useDrafts(snapshot);
            window.reuse = drafts.reuse;
            window.setModelId = modelId => drafts.edit({ modelId });
            const requestForWorkspace = React.useCallback(action => request(action, snapshot.workspace.path), [snapshot.workspace.path]);
            return <main className="chat pane" style={{height:"100%",justifyContent:"end"}}>
              <Composer snapshot={snapshot} values={drafts} request={requestForWorkspace} send={send}
                notify={msg => window.notice=msg} disabled={false} openKnowledge={()=>window.knowledge=true}
                openFiles={()=>window.files=true} />
            </main>;
          }
          createRoot(document.querySelector("#root")).render(<React.StrictMode><Demo/></React.StrictMode>);
        `;
      },
    }],
  });
  await server.listen();
  browser = process.env.MAIN_REMOTE_TEST_WEBKIT ? await webkit.launch()
    : await chromium.launch(process.env.MAIN_REMOTE_TEST_CHROME ? { channel: "chrome" } : {});
});
after(async () => { await browser?.close(); await server?.close(); });

async function open(t, hasTouch = true) {
  const page = await browser.newPage({ viewport: { width: 390, height: 780 }, hasTouch, serviceWorkers: "block" });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  page.setDefaultTimeout(4000);
  await page.goto(server.resolvedUrls.local[0]);
  const input = page.getByTestId("composer-textarea");
  await expect(input).toBeVisible();
  return { page, input, button: name => page.getByRole("button", { name, exact: true }) };
}

test("phone $ picker filters locally, identifies same-name skills and submits the selected reference once", async t => {
  const { page, input, button } = await open(t);
  for (const text of ["cost$100", "\\$review", "$" + "{HOME}"]) {
    await input.fill(text);
    await expect(page.getByRole("listbox")).toHaveCount(0);
  }
  await input.fill("/可视化");
  await input.fill("对比 $");
  const list = page.getByRole("listbox", { name: "技能" });
  await expect(list.getByRole("option")).toHaveCount(2);
  await input.pressSequentially("Uni");
  await expect(list.getByRole("option")).toHaveCount(1);
  assert.deepEqual(await page.evaluate(() => window.skillLoads), ["/demo"]);
  await list.getByRole("option", { name: /Unity/ }).tap();
  await expect(input).toHaveValue("对比");
  const chips = page.getByTestId("skill-selection-chip");
  await expect(chips).toHaveText("$review");
  await expect(page.getByTestId("composer-mode-chip-visualize")).toBeVisible();
  await input.fill("对比 $场景");
  await expect(list.getByRole("option")).toHaveCount(1);
  await input.press("Enter");
  await expect(chips).toHaveCount(1);
  await page.evaluate(() => { window.noAck = true; });
  await button("发送").tap();
  await expect(chips).toHaveCount(1);
  await page.evaluate(() => { window.noAck = false; });
  await button("发送").tap();
  const [attempt, sent] = await page.evaluate(() => window.commands);
  assert.deepEqual(sent, attempt);
  assert.equal(sent.text, "/可视化 对比\n\n[$review](main-skill:s:bbbbbbbb)");
  await expect(chips).toHaveCount(0);
  await page.evaluate(() => window.reuse(window.commands[0].text));
  await expect(input).toHaveValue("对比");
  await expect(chips).toHaveCount(1);
  await chips.tap();
  await expect(chips).toHaveCount(0);
});

test("a late send receipt consumes only the skill selected for that message", async t => {
  const { page, input, button } = await open(t);
  await input.fill("第一条 $Codex");
  await page.getByRole("option").tap();
  await page.evaluate(() => { window.delayReceipt = true; });
  await button("发送").tap();
  await page.waitForFunction(() => !!window.releaseReceipt);
  await input.fill("第二条 $Unity");
  await page.getByRole("option").tap();
  const chips = page.getByTestId("skill-selection-chip");
  await expect(chips).toHaveCount(2);
  await page.evaluate(() => { window.delayReceipt = false; window.releaseReceipt(); });
  await expect(chips).toHaveCount(1);
  await expect(input).toHaveValue("第二条");
  await button("发送").tap();
  assert.deepEqual(await page.evaluate(() => window.commands.map(c => c.text)), [
    "第一条\n\n[$review](main-skill:s:aaaaaaaa)", "第二条\n\n[$review](main-skill:s:bbbbbbbb)",
  ]);
});

test("touch selection works without typing $, stays in its session, and queues manual-only skills in Global Chat", async t => {
  const { page, input, button } = await open(t);
  const chips = page.getByTestId("skill-selection-chip");
  const openSkills = async () => {
    await button("附加文件").tap();
    if (process.env.MAIN_REMOTE_CAPTURE_PREFIX && !await page.evaluate(() => window.skillLoads.length)) {
      await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "add.png", animations: "disabled" });
    }
    await button("选择技能").tap();
  };
  await input.fill("保留正文");
  await openSkills();
  await expect(page.getByRole("option", { name: /Codex/ })).toBeVisible();
  if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) {
    await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "skills.png", animations: "disabled" });
  }
  await page.getByRole("option", { name: /Codex/ }).tap();
  await expect(input).toHaveValue("保留正文");
  await expect(chips).toHaveCount(1);
  await page.evaluate(() => { window.delaySkills = true; });
  await openSkills();
  await page.waitForFunction(() => !!window.releaseSkills);
  await page.evaluate(() => {
    const workspaceKey = "__MAIN_GLOBAL_CHAT__";
    window.update({ workspace:{global:true, path:workspaceKey}, sessionTarget:{workspaceKey, sessionKey:"g", sessionEpoch:"new"},
      isGenerating:true, canGuide:true, guidanceTarget:{runId:"running"} });
  });
  await expect(chips).toHaveCount(0);
  await page.evaluate(() => { window.delaySkills = false; window.releaseSkills(); });
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await input.fill("$");
  await expect(page.getByRole("option")).toHaveCount(2);
  await input.press("Escape");
  await input.fill("");
  await openSkills();
  await page.getByRole("searchbox", { name: "搜索技能" }).fill("Codex");
  await page.getByRole("option").tap();
  await expect(input).toHaveValue("");
  await expect(button("引导")).toHaveCount(0);
  await button("排队").tap();
  const [sent] = await page.evaluate(() => window.commands);
  assert.equal(sent.mode, "queue");
  assert.equal(sent.text, "[$review](main-skill:s:aaaaaaaa)");
  await page.evaluate(() => window.selectWorkspace("/demo"));
  await expect(input).toHaveValue("保留正文");
  await expect(chips).toHaveCount(1);
});

test("Visualize uses a localized chip and leaves task mode and project access alone", async t => {
  const { page, input, button } = await open(t);
  const chip = page.getByTestId("composer-mode-chip-visualize");
  await input.fill("示例 /vis");
  await expect(page.getByRole("option", { name: /可视化/ })).toHaveCount(0);
  await input.fill("/VIS");
  await page.getByRole("option", { name: /可视化/ }).tap();
  await expect(chip).toHaveText("可视化");
  await expect(input).toHaveValue("");
  await expect(button("发送")).toBeDisabled();
  await input.pressSequentially("A vs B");
  await page.evaluate(() => { window.noAck = true; });
  await button("发送").tap();
  await expect(chip).toBeVisible();
  await expect(input).toHaveValue("A vs B");
  await page.evaluate(() => { window.noAck = false; });
  await button("发送").tap();
  const [attempt, sent] = await page.evaluate(() => window.commands);
  assert.deepEqual(sent, attempt);
  assert.equal(sent.text, "/可视化 A vs B");
  assert.equal(sent.explicitIntent, undefined);
  assert.equal(sent.sessionCollaboration, undefined);
  await expect(chip).toHaveCount(0);
  await page.evaluate(() => window.update({ language: "en", workspace: { path: "", global: true } }));
  await expect(input).toHaveAttribute("aria-label", "Message");
  await input.fill("/");
  await expect(page.getByRole("option")).toHaveCount(1);
  await expect(page.getByRole("option")).toContainText("/visualize");
  await input.fill("/可视");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(chip).toHaveText("Visualize");
  await chip.tap();
  await input.fill("@");
  await expect(page.getByRole("listbox")).toHaveCount(0);
});

test("typed Visualize coexists with Plan, survives references and can be removed independently", async t => {
  const { page, input, button } = await open(t);
  const chip = page.getByTestId("composer-mode-chip-visualize");
  await input.fill("/可视化");
  await expect(chip).toHaveText("可视化");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(input).toHaveValue("");
  await input.fill("/plan");
  await input.press("Enter");
  const plan = page.getByTestId("composer-mode-chip-plan");
  await expect(plan).toBeVisible();
  await input.fill("比较 #");
  await page.getByRole("option", { name: "项目规范" }).tap();
  await expect(chip).toBeVisible();
  await expect(input).toHaveValue("比较 ");
  await chip.tap();
  await expect(chip).toHaveCount(0);
  await expect(plan).toBeVisible();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("比较 ");
  await button("发送").tap();
  const sent = await page.evaluate(() => window.commands.at(-1));
  assert.equal(sent.text, "比较");
  assert.equal(sent.explicitIntent, "plan");
  assert.equal(sent.knowledgeReferences.length, 1);
});

test("phone command chips match reasoning text, fit narrow screens and stay removable without hover", async t => {
  const { page, input } = await open(t);
  await page.evaluate(() => window.update({ reasoningControls: [{
    modelId: "local", active: true, kind: "local", model: "Qwen4-35B-A3B-oQ4e-mtp", provider: "OMLX",
    reasoningMode: "auto", reasoningEffort: "auto", advertisedLevels: ["off", "low", "high", "xhigh"],
  }] }));
  const shell = page.getByTestId("composer-input-shell");
  const reasoning = shell.getByTestId("composer-reasoning-trigger");
  await input.fill("/可视化 绘制出以下的界面\n引用画布\n画面构成");
  const chip = shell.getByTestId("composer-mode-chip-visualize");
  await expect(chip).toHaveText("可视化");
  await expect(reasoning).toBeVisible();
  await expect(chip).toHaveCSS("font-size", await reasoning.evaluate(node => getComputedStyle(node).fontSize));
  await expect(chip.locator("svg")).toBeHidden();
  assert.ok((await chip.boundingBox()).width <= 56);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 720 });
    await expect.poll(() => shell.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) await shell.screenshot({
      path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "visualize-" + width + ".png", animations: "disabled",
    });
  }
  await chip.tap();
  await expect(chip).toHaveCount(0);
  await expect(input).toHaveValue("绘制出以下的界面\n引用画布\n画面构成");
});

test("accepting a reference does not move a new selection on the next frame", async t => {
  const { page, input, button } = await open(t);
  await input.fill("参考 #");
  await expect(page.getByRole("option", { name: "项目规范" })).toBeVisible();
  // The user's next select-all can land between committing the picker choice
  // and the next paint. It must still replace the entire draft when typing /.
  const selection = await input.evaluate(async field => {
    const selected = new Promise(resolve => requestAnimationFrame(() => {
      field.select();
      requestAnimationFrame(() => resolve([field.selectionStart, field.selectionEnd]));
    }));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    return selected;
  });
  await expect(button("移除知识库 项目规范")).toBeVisible();
  await expect(input).toHaveValue("参考 ");
  assert.deepEqual(selection, [0, 3]);
  await input.press("/");
  await expect(input).toHaveValue("/");
});

test("references and /plan are consumed on receipt while search and delegation stay selected in this session", async t => {
  const { page, input, button } = await open(t);
  await input.fill("参考 @");
  await page.getByRole("option", { name: "src" }).click();
  await page.getByRole("option", { name: "cart.ts" }).click();
  await expect(button("移除引用 src/cart.ts")).toBeVisible();
  await expect(input).toHaveValue("参考 ");
  await input.fill("参考 #");
  await expect(page.getByRole("option", { name: "项目规范" })).toBeVisible();
  await expect(page.getByText("未启用")).toHaveCount(0);
  await input.press("Enter");
  await expect(button("移除知识库 项目规范")).toBeVisible();
  await input.fill("/");
  await page.getByRole("option", { name: /计划/ }).click();
  await expect(input).toHaveValue("");
  await expect(button("移除计划")).toBeVisible();
  await button("附加文件").click();
  await button("引用知识库").click();
  assert(await page.evaluate(() => window.knowledge));
  await button("联网搜索").click();
  await button("子智能体偏好").click();
  await input.fill("测试计划");
  await button("发送").click();
  const cmd = await page.evaluate(() => window.commands.at(-1));
  assert.equal(cmd.text, "测试计划");
  assert.equal(cmd.explicitIntent, "plan");
  assert.deepEqual(cmd.contextMentions, ["src/cart.ts"]);
  assert.deepEqual(cmd.knowledgeReferences, [{ kbId: "kb1", indexRevision: "r1" }]);
  assert(cmd.webSearchEnabled && cmd.preferSubagents);
  await expect(input).toHaveValue("");
  await expect(button("移除计划")).toHaveCount(0);
  for (const name of ["联网搜索", "子智能体偏好"]) await expect(button(name)).toHaveAttribute("aria-pressed", "true");
  await input.press("Shift+Tab");
  await button("移除计划").click();
  await input.fill("/plan 先分析");
  await button("发送").click();
  const plan = await page.evaluate(() => window.commands.at(-1));
  assert.equal(plan.explicitIntent, "plan");
  assert.equal(plan.text, "先分析");
  assert.ok(plan.webSearchEnabled && plan.preferSubagents);
  assert.deepEqual(plan.contextMentions, []);
  assert.deepEqual(plan.knowledgeReferences, []);
  await page.evaluate(() => window.selectWorkspace("/other"));
  for (const name of ["联网搜索", "子智能体偏好"]) await expect(button(name)).toHaveAttribute("aria-pressed", "false");
  await page.evaluate(() => window.selectWorkspace("/demo"));
  for (const name of ["联网搜索", "子智能体偏好"]) await expect(button(name)).toHaveAttribute("aria-pressed", "true");
  await page.evaluate(() => window.update({ sessionTarget: { workspaceKey: "/demo", sessionKey: "s", sessionEpoch: "new" } }));
  for (const name of ["联网搜索", "子智能体偏好"]) await expect(button(name)).toHaveAttribute("aria-pressed", "false");
});

test("the active toolbar retains its fill, border and contrast when controls lock after sending", async t => {
  const { page, input, button } = await open(t);
  const tools = ["web-search-toggle", "subagent-preference-toggle", "auto-review-toggle", "engine-api-trigger"]
    .map(id => page.getByTestId("composer-" + id));
  await page.evaluate(() => window.update({
    composerPreferences: { webSearchEnabled: true, preferSubagents: true }, autoReview: { enabled: true, locked: false },
    engineManual: { selected: "godot", paused: null },
  }));
  await input.fill("验证高亮");
  await button("发送").tap();
  await expect(input).toHaveValue("");
  await page.evaluate(() => window.update({
    isGenerating: true, agentStatus: "running", autoReview: { enabled: true, locked: true },
  }));
  for (const theme of ["light", "dark", "black"]) {
    await page.evaluate(value => window.theme(value), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    for (const tool of tools) {
      await expect(tool).toBeVisible();
      await expect(tool).toHaveCSS("opacity", "1");
      await expect.poll(() => tool.evaluate(node => {
        const style = getComputedStyle(node, "::before");
        return [style.backgroundColor, style.borderTopColor].every(value =>
          value && value !== "transparent" && value !== "rgba(0, 0, 0, 0)");
      })).toBe(true);
    }
    if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) await page.getByTestId("composer-shell").screenshot({
      path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "active-" + theme + ".png", animations: "disabled",
    });
  }
});

test("the single shield opens a permission menu without granting access and follows the active session", async t => {
  const { page, input, button } = await open(t);
  const shield = page.getByTestId("composer-auto-review-toggle");
  const menu = page.getByRole("dialog", { name: "会话权限" });
  await input.fill("保留草稿");
  for (const [theme, width] of [["light", 390], ["dark", 360], ["black", 320]]) {
    await page.setViewportSize({ width, height: 740 });
    await page.evaluate(value => window.theme(value), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.getByTestId("composer-permissions").getByRole("button")).toHaveCount(1);
    await shield.tap();
    await expect(menu).toBeInViewport();
    const bounds = await menu.boundingBox();
    assert.ok(bounds.y + bounds.height <= (await input.boundingBox()).y);
    await expect(menu.getByRole("button")).toHaveCount(3);
    await expect(page.getByTestId("composer-permissions-default")).toBeFocused();
    const full = page.getByTestId("composer-permissions-full");
    await expect(full).toBeEnabled();
    await expect(full).toContainText("完全访问");
    await expect(full).toBeInViewport();
    assert.ok(await menu.evaluate(el => el.scrollWidth <= el.clientWidth));
    if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) await page.screenshot({
      path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "permissions-" + theme + ".png",
    });
    await page.keyboard.press("Escape");
    await expect(shield).toBeFocused();
    await expect(menu).toBeHidden();
    await shield.tap();
    await button("附加文件").tap();
    await expect(menu).toBeHidden();
    await expect(page.getByRole("group", { name: "附加文件" })).toBeVisible();
    await page.touchscreen.tap(8, 8);
    await expect(page.getByRole("group", { name: "附加文件" })).toBeHidden();
    await input.tap();
    await expect(input).toHaveValue("保留草稿");
  }
  await shield.tap();
  await page.evaluate(() => window.selectWorkspace("/another"));
  await expect(menu).toBeHidden();
  assert.deepEqual(await page.evaluate(() => window.commands), []);
});

test("enabling Full Access confirms explicitly, renders the amber pill without overflow, and locks while running", async t => {
  const { page } = await open(t);
  const shield = page.getByTestId("composer-auto-review-toggle");
  const full = page.getByTestId("composer-permissions-full");
  await shield.tap();
  page.once("dialog", dialog => dialog.dismiss());
  await full.tap();
  assert.deepEqual(await page.evaluate(() => window.commands), []);
  await shield.tap();
  page.once("dialog", dialog => dialog.accept());
  await full.tap();
  const cmd = await page.evaluate(() => window.commands.at(-1));
  assert.equal(cmd.type, "set_auto_review");
  assert.equal(cmd.enabled, true);
  assert.equal(cmd.fullAccess, true);
  assert.equal(cmd.confirmed, true);
  await page.evaluate(() => window.update({
    autoReview: { enabled: true, locked: false, fullAccess: true, fullAccessLocked: false },
  }));
  for (const [theme, width] of [["light", 390], ["dark", 360], ["black", 320]]) {
    await page.setViewportSize({ width, height: 740 });
    await page.evaluate(value => window.theme(value), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(shield).toHaveClass(/permission-full-trigger/);
    await expect(shield).toContainText("完全访问");
    const box = await shield.boundingBox();
    assert.ok(box && box.width > 64 && box.height >= 28);
    assert.ok(await page.getByTestId("composer-shell").evaluate(el => el.scrollWidth <= el.clientWidth));
    if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) await page.getByTestId("composer-shell").screenshot({
      path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "full-access-" + theme + ".png",
    });
  }
  await page.evaluate(() => window.update({
    isGenerating: true, agentStatus: "running",
    autoReview: { enabled: true, locked: false, fullAccess: true, fullAccessLocked: true },
  }));
  await shield.tap();
  await expect(full).toBeDisabled();
});

test("Plan remains in task modes and Shift+Tab without a separate toolbar shortcut", async t => {
  const { page, input, button } = await open(t);
  await page.setViewportSize({ width: 320, height: 700 });
  const plan = page.getByTestId("composer-mode-chip-plan");
  await expect(page.getByTestId("composer-plan-toggle")).toHaveCount(0);
  await button("附加文件").click();
  await button("任务模式").click();
  await button("计划").click();
  await expect(plan).toBeVisible();
  await expect(plan.locator("svg")).toBeHidden();
  await input.fill("检查构建");
  await button("发送").click();
  await expect(plan).toHaveCount(0);
  await input.fill("/grill-me 明确范围");
  const ask = page.getByTestId("composer-mode-chip-grill");
  await expect(ask).toHaveText("询问");
  await expect(input).toHaveValue("明确范围");
  await button("发送").click();
  await expect(ask).toHaveCount(0);
  await input.fill("/grill-me 先问再计划");
  await input.press("Shift+Tab");
  await expect(plan).toBeVisible();
  await button("发送").click();
  await input.fill("/询问");
  await page.getByRole("option", { name: /先提问/ }).click();
  await expect(ask).toHaveText("询问");
  await expect(input).toHaveValue("");
  await input.pressSequentially("Clarify");
  await button("发送").click();
  const commands = await page.evaluate(() => window.commands);
  assert.deepEqual(commands.map(c => [c.text, c.explicitIntent]), [
    ["检查构建", "plan"], ["/grill-me 明确范围", undefined], ["/grill-me 先问再计划", "plan"], ["/问我 Clarify", undefined],
  ]);
  await page.evaluate(() => window.update({ workspace: { global: true } }));
  await expect(plan).toHaveCount(0);
});

test("guide retries retain identity, queue is independent, and selected options never get discarded", async t => {
  const { page, input, button } = await open(t);
  await page.evaluate(() => {
    window.noAck = true;
    window.update({ isGenerating: true, canGuide: true, guidanceTarget: { runId: "r" }, stopTarget: { runId: "r" } });
  });
  await input.fill("新消息");
  await button("引导").click();
  await button("引导").click();
  await button("排队").click();
  const [guide, retry, queued] = await page.evaluate(() => window.commands);
  assert.equal(guide.type, "guide_run");
  assert.deepEqual(guide, retry);
  assert.equal(queued.type, "send_instruction");
  assert.equal(queued.mode, "queue");
  assert.notEqual(guide.commandId, queued.commandId);
  await button("联网搜索").click();
  await expect(button("引导")).toHaveCount(0);
  await expect(button("排队")).toBeEnabled();
  await expect(page.getByTestId("composer-auto-review-toggle")).toBeEnabled();
  await button("停止运行").click();
  assert.equal(await page.evaluate(() => window.commands.at(-1).type), "stop_generation");
});

test("usage follows the host and draft, toolbar survives folds and themes, keyboard respects IME", async t => {
  for (const touch of [true, false]) {
    const { page, input, button } = await open(t, touch);
    await button("本地上下文用量").click();
    await expect(page.getByRole("tooltip")).toContainText("25.0%");
    const body = "1234567890";
    await input.fill(body + " $Codex");
    await page.getByRole("option").click();
    await expect(input).toHaveValue(body);
    await button("本地上下文用量").click();
    // Match desktop's editable-body estimate, excluding the encoded skill reference.
    const expected = (2048 + estimateDraftTokens(body, 0)).toLocaleString("zh-CN");
    await expect(page.getByRole("tooltip")).toContainText(expected + " / 8,192");
    await input.press("Escape");
    await page.evaluate(() => window.update({ usage: { profile: "cloud", historyTokens: 0, contextLimit: 8192, api: {
      reported: 1, pending: 0, unreported: 1, totalTokens: 123, inputTokens: 110, outputTokens: 13, cacheReports: 0,
    } } }));
    await button("云端 Token 用量").click();
    await expect(page.getByRole("tooltip")).toContainText("123 tokens（部分）");
    await input.press("Escape");
    for (const [theme, width] of [["dark", 900], ["light", 320], ["black", 390], ["light", 768]]) {
      await page.setViewportSize({ width, height: 610 });
      await page.evaluate(value => window.theme(value), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(input).toHaveValue(body);
      await expect(button("发送")).toBeVisible();
      await expect(page.getByTestId("composer-auto-review-toggle")).toBeVisible();
      const valid = await page.locator(".composer").evaluate((footer, touch) =>
        footer.scrollWidth <= footer.clientWidth && [...footer.querySelectorAll(".compose-controls button")].every(b =>
          b.textContent === "" && b.title && b.title === b.getAttribute("aria-label") && b.querySelector("svg")
          && (!touch || (b.clientWidth >= 44 && b.clientHeight >= 44))), touch);
      assert(valid);
    }
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    assert.equal(await page.evaluate(() => window.commands.length), 0);
    await input.press("Enter");
    if (touch) {
      await expect(input).toHaveValue(body + "\n");
      await input.press("Control+Enter");
    }
    await expect(input).toHaveValue("");
    assert.equal(await page.evaluate(() => window.commands.length), 1);
  }
});

test("the code icon selects, pauses and resumes a workspace engine API independently of task mode", async t => {
  const { page, input, button } = await open(t);
  await page.setViewportSize({ width: 768, height: 700 });
  const selectWorkspace = path => page.evaluate(path => window.selectWorkspace(path), path);
  const trigger = page.getByTestId("composer-engine-api-trigger");
  const panel = page.getByTestId("composer-engine-api-panel");
  const toggle = panel.getByTestId("composer-engine-api-toggle");
  const versions = panel.getByTestId("composer-engine-api-unity-versions");
  const plan = page.getByTestId("composer-mode-chip-plan");
  await selectWorkspace("/demo");
  await expect(trigger).toHaveAccessibleName("引擎 API");
  await expect(trigger.locator("svg")).toBeVisible();
  const controls = page.locator(".compose-controls");
  await expect(controls.getByRole("button", { name: "任务模式" })).toHaveCount(0);
  const order = await Promise.all(["auto-review-toggle", "engine-api-trigger", "help-button"].map(
    name => page.getByTestId("composer-" + name).evaluate(el => el.getBoundingClientRect().left)));
  assert(order[0] < order[1] && order[1] < order[2]);

  await input.fill("检查物理系统");
  await button("附加文件").click();
  await page.getByRole("group", { name: "附加文件" }).getByRole("button", { name: "任务模式" }).click();
  await button("计划").click();
  await expect(plan).toBeVisible();
  assert.deepEqual(await page.evaluate(() => window.engineActions), []);

  await trigger.click();
  await expect(panel).toHaveRole("dialog");
  await expect(panel).toHaveAccessibleName("引擎 API");
  await expect(toggle).toHaveCount(0);
  await expect(versions.locator("summary")).toContainText("2 个版本");
  await expect(versions.getByTestId("composer-engine-api-unity6")).toBeHidden();
  assert.deepEqual(await page.evaluate(() => window.engineActions), [{ path: "/demo", kind: "engineManual" }]);
  await versions.locator("summary").click();
  await versions.getByTestId("composer-engine-api-unity-6000.6").click();
  await expect(panel).toBeHidden();
  await expect(trigger).toHaveAttribute("data-engine-preset", "unity-6000.6");
  await expect(trigger).toHaveAttribute("title", /6000\.6/);
  await expect(trigger.locator("img")).toBeVisible();
  await expect.poll(() => trigger.locator("img").evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
  await expect(input).toHaveValue("检查物理系统");
  await expect(plan).toBeVisible();

  await trigger.click();
  await expect(toggle).toHaveRole("switch");
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(trigger).not.toHaveAttribute("data-engine-preset");
  await expect(panel).toContainText("Unity 6000.6");
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();

  await selectWorkspace("/other");
  await expect(input).toHaveValue("");
  await trigger.click();
  await expect(panel.getByTestId("composer-engine-api-godot")).toBeVisible();
  await expect(toggle).toHaveCount(0);
  await panel.getByTestId("composer-engine-api-godot").click();
  await expect(trigger).toHaveAttribute("data-engine-preset", "godot");
  await selectWorkspace("/demo");
  await expect(input).toHaveValue("检查物理系统");
  await expect(trigger).not.toHaveAttribute("data-engine-preset");
  await trigger.click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(trigger).toHaveAttribute("data-engine-preset", "unity-6000.6");
  await page.keyboard.press("Escape");
  const writes = await page.evaluate(() => window.engineActions.filter(action => "presetId" in action));
  assert.deepEqual(writes, [
    { path: "/demo", kind: "engineManual", presetId: "unity-6000.6", expected: { selected: null, paused: null } },
    { path: "/demo", kind: "engineManual", presetId: null, expected: { selected: "unity-6000.6", paused: null } },
    { path: "/other", kind: "engineManual", presetId: "godot", expected: { selected: null, paused: null } },
    { path: "/demo", kind: "engineManual", presetId: "unity-6000.6", expected: { selected: null, paused: "unity-6000.6" } },
  ]);
  await expect(plan).toBeVisible();
  await button("发送").click();
  const commands = await page.evaluate(() => window.commands);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].explicitIntent, "plan");
  assert.equal(commands[0].text, "检查物理系统");
  assert.deepEqual(commands[0].knowledgeReferences, []);
  await expect(trigger).toHaveAttribute("data-engine-preset", "unity-6000.6");
});

test("engine API stays reachable on narrow screens and is absent with an older host", async t => {
  const { page, input, button } = await open(t);
  const trigger = page.getByTestId("composer-engine-api-trigger");
  const panel = page.getByTestId("composer-engine-api-panel");
  await expect(trigger).toHaveCount(0);
  await button("附加文件").click();
  await expect(button("引擎 API")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "附加文件" }).getByRole("button", { name: "任务模式" })).toBeVisible();
  await button("附加文件").click();
  assert.deepEqual(await page.evaluate(() => window.engineActions), []);

  await page.evaluate(() => window.selectWorkspace("/demo"));
  await expect(trigger).toBeVisible();
  await trigger.click();
  await expect(panel.getByTestId("composer-engine-api-ue6_verse")).toHaveAttribute("title", "获取并关联");
  await panel.getByTestId("composer-engine-api-unity-versions").locator("summary").click();
  await expect.poll(() => panel.locator("img").evaluateAll(images =>
    images.length === 4 && images.every(img => img.complete && img.naturalWidth > 0))).toBe(true);
  const prefix = process.env.MAIN_REMOTE_CAPTURE_PREFIX;
  if (prefix) await page.screenshot({ path: prefix + "engine-390.png", animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await page.setViewportSize({ width: 320, height: 545 });
  await input.fill("执行中补充");
  await page.evaluate(() => window.update({
    isGenerating: true, canGuide: true, guidanceTarget: { runId: "r" }, stopTarget: { runId: "r" },
  }));
  await expect(button("引导")).toBeVisible();
  await expect(page.getByTestId("composer-auto-review-toggle")).toBeVisible();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  if (!await trigger.isVisible()) await button("附加文件").click();
  await trigger.click();
  await expect(panel.getByTestId("composer-engine-api-godot")).toBeVisible();
  const bounds = await panel.boundingBox();
  assert(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 320 && bounds.y + bounds.height <= 545);
  assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
  if (prefix) await page.screenshot({ path: prefix + "engine-320.png", animations: "disabled" });
  await panel.getByTestId("composer-engine-api-godot").click();
  await expect(panel).toBeHidden();
  await expect(input).toHaveValue("执行中补充");
  await expect(button("引导")).toBeVisible();
  await page.setViewportSize({ width: 870, height: 720 });
  await expect(trigger).toHaveAttribute("data-engine-preset", "godot");
  await expect(button("任务模式")).toHaveCount(0);
  await page.evaluate(() => window.update({ engineManual: null }));
  await expect(trigger).toHaveCount(0);
});

test("reasoning capsule popover matches desktop Codex design across themes, touch dragging, cloud models, and narrow viewports", async t => {
  const { page, input, button } = await open(t, true);
  const trigger = page.getByTestId("composer-reasoning-trigger");
  const panel = page.getByTestId("composer-reasoning-panel");
  const autoBtn = page.getByTestId("composer-reasoning-mode-auto");
  const brainBtn = page.getByTestId("composer-reasoning-mode-off");
  const activeLabel = page.getByTestId("composer-reasoning-active-label");
  const prefix = process.env.MAIN_REMOTE_CAPTURE_PREFIX;

  // Older hosts omitting reasoningControls hide the control cleanly.
  await expect(trigger).toHaveCount(0);

  const localQwen4 = {
    modelId: "local",
    active: true,
    kind: "local",
    model: "Qwen4-35B-A3B-oQ4e-mtp",
    provider: "OMLX",
    reasoningMode: "auto",
    reasoningEffort: "auto",
    advertisedLevels: ["off", "low", "high", "xhigh"],
  };
  const cloudResponses = {
    modelId: "cloud:openai-1",
    active: false,
    kind: "openai_responses",
    model: "gpt-5.4",
    reasoningEffort: "high",
  };
  const cloudKimi = {
    modelId: "cloud:kimi-1",
    active: false,
    kind: "kimi_reasoning_effort",
    model: "kimi-k2.5",
    reasoningEffort: "high",
  };

  await page.evaluate((controls) => {
    window.commands = [];
    window.update({ reasoningControls: controls });
  }, [localQwen4, cloudResponses, cloudKimi]);

  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveText("默认");
  await expect(trigger).toHaveClass(/\bis-active\b/);
  // Trigger lives in composer-actions beside Send, not inside compose-controls.
  assert.equal(await trigger.evaluate(el => Boolean(el.closest(".composer-actions"))), true);
  assert.equal(await trigger.evaluate(el => Boolean(el.closest(".compose-controls"))), false);

  await trigger.click();
  await expect(panel).toBeVisible();
  await expect(activeLabel).toHaveText("默认");
  await expect(page.getByTestId("composer-reasoning-model-label")).toHaveText("Qwen4-35B-A3B-oQ4e-mtp");
  await expect(page.getByTestId("composer-reasoning-open-settings")).toHaveCount(0);
  // Detached left Auto button has sparkle SVG and zero text inside.
  assert.equal(await autoBtn.textContent(), "");
  await expect(autoBtn.locator("svg")).toBeVisible();
  await expect(brainBtn).toHaveAttribute("aria-pressed", "true");
  // Qwen4 dynamic stops: only low / high / xhigh, no medium, zero text below slider.
  await expect(page.getByTestId("composer-reasoning-effort-low")).toBeVisible();
  await expect(page.getByTestId("composer-reasoning-effort-medium")).toHaveCount(0);
  await expect(page.getByTestId("composer-reasoning-effort-high")).toBeVisible();
  await expect(page.getByTestId("composer-reasoning-effort-xhigh")).toBeVisible();
  assert.equal(await panel.locator(".composer-reasoning-meta").count(), 0);

  // Verify compact width, anchoring above compose box, and viewport fit across themes/widths.
  for (const [theme, width] of [["dark", 390], ["light", 390], ["black", 320]]) {
    await page.setViewportSize({ width, height: 740 });
    await page.evaluate(value => window.theme(value), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const bounds = await panel.boundingBox();
    const inputBox = await input.boundingBox();
    assert.ok(bounds && inputBox);
    assert.ok(bounds.width <= 232, `Expected compact width <= 232, got ${bounds.width}`);
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, `Popover overflowed viewport ${width}`);
    assert.ok(bounds.y + bounds.height <= inputBox.y + 1, "Popover must sit above the input textarea");
    assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await page.locator(".composer").evaluate(el => el.scrollWidth <= el.clientWidth), true);
    if (prefix) await page.screenshot({ path: `${prefix}auto-${theme}-${width}.png`, animations: "disabled" });
  }

  // Return to 390 dark and test click + drag (commitOnRelease emits ONE command on release).
  await page.setViewportSize({ width: 390, height: 740 });
  await page.evaluate(() => window.theme("dark"));
  await page.getByTestId("composer-reasoning-effort-low").click();
  await expect(activeLabel).toHaveText("Low");
  assert.deepEqual(
    await page.evaluate(() => window.commands.at(-1)),
    { type: "set_reasoning_control", commandId: "command", target: { workspaceKey: "/demo", sessionKey: "s", sessionEpoch: "current" }, modelId: "local", reasoningEffort: "low" },
  );
  // Mirror host acknowledgement into snapshot.
  await page.evaluate((controls) => window.update({ reasoningControls: controls }), [
    { ...localQwen4, reasoningMode: "on", reasoningEffort: "low" }, cloudResponses, cloudKimi,
  ]);

  const countBeforeDrag = await page.evaluate(() => window.commands.length);
  const lowBox = await page.getByTestId("composer-reasoning-effort-low").boundingBox();
  const xhighBox = await page.getByTestId("composer-reasoning-effort-xhigh").boundingBox();
  await page.mouse.move(lowBox.x + lowBox.width / 2, lowBox.y + lowBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(xhighBox.x + xhighBox.width / 2, xhighBox.y + xhighBox.height / 2, { steps: 6 });
  // Label previews live mid-drag before release!
  await expect(activeLabel).toHaveText("XHigh");
  assert.equal(await page.evaluate(() => window.commands.length), countBeforeDrag);
  await page.mouse.up();
  assert.equal(await page.evaluate(() => window.commands.length), countBeforeDrag + 1);
  assert.equal(await page.evaluate(() => window.commands.at(-1).reasoningEffort), "xhigh");
  await page.evaluate(controls => window.mirrorControls(controls), [
    { ...localQwen4, reasoningMode: "on", reasoningEffort: "xhigh" }, cloudResponses, cloudKimi,
  ]);
  await expect(activeLabel).toHaveText("XHigh");
  await expect(trigger).toHaveText("XHigh");
  if (prefix) await page.screenshot({ path: `${prefix}xhigh-dark-390.png`, animations: "disabled" });

  // Keyboard navigation steps down XHigh -> High.
  await page.keyboard.press("ArrowLeft");
  await expect(activeLabel).toHaveText("High");
  assert.equal(await page.evaluate(() => window.commands.at(-1).reasoningEffort), "high");
  await page.evaluate((controls) => window.update({ reasoningControls: controls }), [
    { ...localQwen4, reasoningMode: "on", reasoningEffort: "high" }, cloudResponses, cloudKimi,
  ]);

  // Top-right Brain toggles thinking Off and preserves theme contrast.
  await brainBtn.click();
  await expect(activeLabel).toHaveText("关闭");
  await expect(brainBtn).toHaveAttribute("aria-pressed", "false");
  assert.equal(await page.evaluate(() => window.commands.at(-1).reasoningMode), "off");
  await page.evaluate((controls) => window.update({ reasoningControls: controls }), [
    { ...localQwen4, reasoningMode: "off", reasoningEffort: "high" }, cloudResponses, cloudKimi,
  ]);
  await expect(activeLabel).toHaveText("关闭");
  await expect(trigger).toHaveText("关闭");
  if (prefix) await page.screenshot({ path: `${prefix}off-dark-390.png`, animations: "disabled" });

  // Clicking Auto sparkle button resets to auto mode.
  await autoBtn.click();
  await expect(activeLabel).toHaveText("默认");
  await expect(trigger).toHaveText("默认");
  await expect(trigger).toHaveClass(/\bis-active\b/);
  assert.equal(await page.evaluate(() => window.commands.at(-1).reasoningMode), "auto");
  await page.evaluate((controls) => window.update({ reasoningControls: controls }), [
    localQwen4, cloudResponses, cloudKimi,
  ]);

  // Switch selected draft model to Cloud OpenAI Responses (6 stops + reset button + Brain toggle).
  await page.evaluate(() => window.setModelId("cloud:openai-1"));
  await expect(page.getByTestId("composer-reasoning-model-label")).toHaveText("gpt-5.4");
  await expect(page.getByTestId("composer-reasoning-effort-none")).toBeVisible();
  await expect(page.getByTestId("composer-reasoning-effort-minimal")).toBeVisible();
  await expect(page.getByTestId("composer-reasoning-effort-medium")).toBeVisible();
  await page.getByLabel("关闭思考").click();
  assert.deepEqual(
    await page.evaluate(() => {
      const last = window.commands.at(-1);
      return [last.modelId, last.reasoningEffort];
    }),
    ["cloud:openai-1", "none"],
  );
  await page.evaluate((controls) => window.update({ reasoningControls: controls }), [
    localQwen4, { ...cloudResponses, reasoningEffort: "none" }, cloudKimi,
  ]);
  await page.getByLabel("开启思考").click();
  assert.equal(await page.evaluate(() => window.commands.at(-1).reasoningEffort), "high");

  // Switch selected draft model to Cloud Kimi (3 stops, Brain always on / disabled).
  await page.evaluate(() => window.setModelId("cloud:kimi-1"));
  await expect(page.getByTestId("composer-reasoning-model-label")).toHaveText("kimi-k2.5");
  await expect(page.getByTestId("composer-reasoning-effort-none")).toHaveCount(0);
  await expect(page.getByTestId("composer-reasoning-effort-medium")).toHaveCount(0);
  await expect(page.getByLabel("当前模型始终开启思考")).toBeDisabled();

  // Escape closes popover and restores focus to trigger.
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();

  // Opening during a run is blocked and an open popover closes immediately when a run starts.
  await trigger.click();
  await expect(panel).toBeVisible();
  await page.evaluate(() => window.update({ isGenerating: true, agentStatus: "running", stopTarget: { runId: "r" } }));
  await expect(panel).toBeHidden();
  await expect(trigger).toBeDisabled();
  await expect(button("停止运行")).toBeVisible();
});

test("mobile plans respect the subagent switch and retired shortcuts stay plain text", async t => {
  const {page, input, button} = await open(t);
  await page.evaluate(() => window.update({ sessions: [{ id:1, active:true, collaboration: { members:[] } }],
    composerPreferences:{webSearchEnabled:true,preferSubagents:true} }));
  await input.fill("/");
  await expect(page.getByRole("option", { name: /计划/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /协作/ })).toHaveCount(0);
  await page.getByRole("option", { name: /计划/ }).click();
  const plan = page.getByTestId("composer-mode-chip-plan");
  await expect(plan).toBeVisible();
  await expect(button("子智能体偏好")).toBeEnabled();
  await input.fill("修复保存问题");
  await button("发送").click();
  const submission = await page.evaluate(() => window.commands.at(-1));
  assert.equal(submission.sessionCollaboration, undefined);
  assert.equal(submission.preferSubagents, true);
  assert.equal(submission.explicitIntent, "plan");
  assert.equal(submission.text, "修复保存问题");
  await expect(button("子智能体偏好")).toHaveAttribute("aria-pressed","true");
  await page.evaluate(() => window.update({isGenerating:true,agentStatus:"running",
    stopTarget:{sessionKey:"s",sessionEpoch:"current",turnId:"t",runId:"r",attemptId:"a",parentRunId:null}}));
  await expect(button("子智能体偏好")).toBeDisabled();
  await input.fill("/协作 新玩家默认用中画质");
  await expect(page.getByTestId("enable-collaboration-now")).toHaveCount(0);
  await page.getByTestId("composer-queue-button").click();
  const queued = await page.evaluate(() => window.commands.at(-1));
  assert.equal(queued.type,"send_instruction");
  assert.equal(queued.text,"/协作 新玩家默认用中画质");
  assert.equal(queued.preferSubagents, true);
  assert.equal(queued.sessionCollaboration, undefined);
  await expect(page.getByTestId("composer-stop-button")).toHaveAttribute("aria-label","停止运行");
  await page.getByTestId("composer-stop-button").click();
  assert.equal(await page.evaluate(() => window.commands.at(-1).type),"stop_generation");
});
