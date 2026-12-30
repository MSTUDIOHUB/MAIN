import test, { after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect, webkit } from "@playwright/test";
import { createServer } from "vite";
import { createTsModuleLoader } from "../../tests/node/tsModuleLoader.mjs";

const path = name => fileURLToPath(new URL("../" + name, import.meta.url));
const load = createTsModuleLoader();
const { activityModel, transcriptRows } = load(path("src/timelineModel.ts"));
const { projectTaskBlocks } = load(path("../src/lib/remoteControl/projector.ts"));

function read(id, turnId) {
  return { type: "tool", id, turnId, toolName: "read_file", target: "src/test" + id + ".ts",
    toolStatus: "executed", message: "File receipt " + id };
}

test("the web activity uses desktop groupings, keeps final replies and separates old prompts without turn ids", () => {
  const rows = transcriptRows(projectTaskBlocks([
    { id: 1, type: "user", content: "Start" },
    read(2), read(3),
    { id: 4, type: "agent", content: "Done." },
    { id: 5, type: "user", content: "Again", turnId: "b" },
    { id: 6, type: "agent", turnId: "b", visibility: "hidden_process", content: "private" },
    { id: 7, type: "agent", turnId: "b", visibility: "assistant_update", content: "Interim" },
    { ...read(8, "b"), toolName: "project.read", executionName: "read_file" },
    read(9, "b"),
    { id: 10, type: "agent", turnId: "b", visibility: "assistant_update", content: "Finished" },
    { id: 11, type: "agent", turnId: "b", visibility: "assistant_final", content: "Finished" },
    { id: 12, type: "thought", content: "private" },
  ], false));
  assert.deepEqual(rows.map(row => row.block?.id ?? row.blocks.map(b => b.id)), [1, [2, 3], 4, 5, [7, 8, 9], 11]);
  assert.equal(transcriptRows([{ id: 42, type: "agent", visibility: "assistant_update", content: "Waiting for input" }])[0].kind, "message");
  for (const activity of [rows[1], rows[4]]) {
    const { steps } = activityModel(activity.blocks, "zh");
    assert.equal(steps.length, 1);
    assert.equal(steps[0].kind, "inspect");
    assert.equal(steps[0].items.length, 2);
  }
});

test("failed delegation attempts remain distinct from command failures", () => {
  const tools = ["spawn_subagent", "run_command", "spawn_subagent"].map((executionName, i) =>
    ({ ...read(i + 1, "a"), executionName, toolOutcome: "failed", toolStatus: "failed" }));
  const { issues } = activityModel(tools, "zh");
  assert.equal(issues.failed, 3);
  assert.equal(issues.label, "命令失败 1 · 委派失败 2");
});

test("search does not join turns and failures, partial Diffs and unknown tool names survive grouping", () => {
  const rows = transcriptRows([read(1, "a"), { id: 2, type: "user", content: "Again" }, read(3, "b"),
    { ...read(4, "c"), toolName: "thirdParty", toolOutcome: "failed",
      diff: { path: "src/test4.ts", added: 1, removed: 2 } }], "RECEIPT");
  assert.deepEqual(rows.map(row => row.blocks[0].id), [1, 3, 4]);
  const result = activityModel(rows[2].blocks, "en");
  assert.equal(result.issues.failed, 1);
  assert.equal(result.entries.get(4).items[0].diff.path, "src/test4.ts");
});

test("context chips carry display labels without attachment bytes, host paths or private progress", () => {
  const records = projectTaskBlocks([
    { id: 1, type: "user", content: "", images: ["raw-image"],
      contextItems: [{ kind: "attachment", path: "/private/report.txt", label: "report.txt",
        attachment: { content: "raw-data" } }, { kind: "image", previewDataUrl: "raw-image", label: "Screenshot" }] },
    { id: 2, type: "progress", turnPhase: { domain: "plan_runtime" }, title: "internal" },
  ], false);
  assert.equal(records.length, 1);
  assert.equal(records[0].imageCount, 1);
  assert.deepEqual(records[0].contextItems.map(c => c.label), ["report.txt", "Screenshot"]);
  assert.doesNotMatch(JSON.stringify(records), /raw-|private|internal/);
});

test("task cards use the latest projection across pages and stay independent of search and activity", () => {
  const turnId = "fix";
  const stale = { turnId, tasks: [{ id: "test", text: "Old list", status: "pending" }] };
  const progress = { turnId, turnStatus: "done", isLive: false,
    tasks: [{ id: "test", text: "**Validate** the patch", status: "completed" }] };
  const blocks = [
    { ...read(8, turnId), taskProgress: stale },
    { type: "user", id: 9, turnId, content: "Also test this", isGuidance: true },
    { type: "jobList", id: 10, turnId, jobs: [{ id: "job", subject: "Legacy task", status: "pending" }] },
    read(11, turnId),
    { type: "agent", id: 12, turnId, visibility: "assistant_final", content: "Done.", taskProgress: progress },
  ];
  const rows = transcriptRows(blocks);
  assert.deepEqual(rows.map(r => r.kind), ["activity", "message", "activity", "tasks", "message"]);
  assert.deepEqual(rows[2].blocks.map(b => b.id), [11]);
  assert.deepEqual(rows[3].progress, progress);
  assert.deepEqual(transcriptRows(blocks, "VALIDATE THE PATCH"), [rows[3]]);
  assert.deepEqual(transcriptRows(blocks, "Old list"), []);
  assert.deepEqual(transcriptRows(blocks, "legacy task"), []);
  assert.deepEqual(transcriptRows(blocks, "Done."), [rows[4]]);
  assert.deepEqual(transcriptRows(blocks, "Validate", true), []);
  assert.ok(!transcriptRows(blocks, "", true).some(r => r.kind === "tasks"));
  assert.ok(!transcriptRows([{ ...read(13, "other"), taskProgress: progress }]).some(r => r.kind === "tasks"));
});

test("turn headers and agents use the newest matching anchor across pages and guidance", () => {
  const turnId = "fix";
  const turnDisplay = { turnId, title: "Fix layout", statusLabel: "Completed",
    subagents: { created: 1, active: 0, closed: 1, recent: [{ name: "Ada", label: "Completed" }] } };
  const blocks = [
    { ...read(1, turnId), turnDisplay: { ...turnDisplay, title: "Old title", subagents: undefined, delegationNotice: "Earlier" } },
    { type: "user", id: 2, turnId, content: "Test it", isGuidance: true, turnDisplay },
    { type: "user", id: 3, turnId, content: "And report", isGuidance: true },
    { type: "agent", id: 4, turnId, visibility: "assistant_final", content: "Done.", turnDisplay },
  ];
  const rows = transcriptRows(blocks);
  assert.deepEqual(rows.map(row => row.kind), ["header", "activity", "message", "message", "agents", "message"]);
  assert.equal(rows[0].turn.title, turnDisplay.title);
  assert.deepEqual(transcriptRows(blocks, "ADA"), [rows[4]]);
  assert.deepEqual(transcriptRows(blocks, "earlier"), []);
  assert.deepEqual(transcriptRows(blocks, "ADA", true), []);
  assert.deepEqual(transcriptRows([{ ...read(5, "other"), turnDisplay }], "ADA"), []);
});

test("legacy job lists and completed plan markup each produce one checklist with no raw JSON or hidden thoughts", () => {
  const job = { id: "one", subject: "Read documentation", status: "in_progress" };
  const plan = '<plan>[{"id":"two","subject":"Run regressions","status":"completed"}]</plan>';
  const blocks = [
    { id: 1, type: "user", content: "First" },
    { id: 2, type: "jobList", jobs: [job] },
    { id: 3, type: "agent", content: "Next." },
    { id: 4, type: "user", content: "Second" },
    { id: 5, type: "jobList", jobs: [job] },
    { id: 6, type: "agent", content: plan + "\n\nPassed." },
  ];
  const rows = transcriptRows(blocks);
  assert.deepEqual(rows.map(r => r.kind), ["message", "tasks", "message", "message", "tasks", "message"]);
  assert.deepEqual(rows[1].progress.tasks, [{ id: "one", text: job.subject, status: job.status }]);
  assert.deepEqual(rows[4].progress.tasks, [{ id: "two", text: "Run regressions", status: "completed" }]);
  assert.equal(rows[5].block.content, "Passed.");
  assert.deepEqual(transcriptRows(blocks, "regression"), [rows[4]]);
  assert.deepEqual(transcriptRows([{ id: 7, type: "agent", content: "<thought>" + plan + "</thought>" }]), []);
  assert.ok(!transcriptRows([{ id: 8, type: "agent", streaming: true, content: plan }]).some(r => r.kind === "tasks"));
  assert.deepEqual(transcriptRows([{ id: 9, type: "jobList", jobs: [] }]), []);
});

let server, browser;
async function startTimeline() {
  server = await createServer({
    // This entry replaces the app module. Keep its optimized imports separate from the full workbench.
    cacheDir: path("node_modules/.vite-timeline"),
    root: path(""), mode: "test", server: { host: "127.0.0.1", port: 0, hmr: false }, logLevel: "error",
    plugins: [{
      name: "mount-timeline", enforce: "pre",
      load(id) {
        if (id !== path("src/main.tsx")) return;
        return [
          'import React from "react"; import { createRoot } from "react-dom/client";',
          'import { Timeline } from "./Timeline"; import { useTheme } from "./useTheme"; import "./styles.css";',
          'function Theme() { useTheme(); return null; }',
          'const root = createRoot(document.querySelector("#root"));',
          'window.renderChat = (blocks, filter, files, global, language = "zh") => root.render(<div className="chat pane" style={{height:"100%"}}>',
          '<Theme /><Timeline filter={filter} snapshot={{ workspace: { path: "/demo", available: true, global }, language, capabilities: files ? ["files"] : [] }}',
          'history={{ blocks }} onOpenFile={path => window.opened = path} onFork={id => window.fork = id}',
          'onReuse={text => window.reuse = text} onDiff={id => window.diff = id} /></div>);',
        ].join("\n");
      },
    }],
  });
  await server.listen();
  browser = await (process.env.MAIN_REMOTE_TEST_WEBKIT === "1" ? webkit : chromium).launch();
}
after(async () => {
  await browser?.close();
  await server?.close();
});

async function mountTimeline(t) {
  if (!browser) await startTimeline();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  t.after(() => page.close());
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForFunction(() => typeof window.renderChat === "function");
  return { page, errors };
}

test("phone Visualize renders final charts and calculations, quotes locally and keeps static answers readable", async t => {
  const { page, errors } = await mountTimeline(t);
  const chart = { view: "chart", title: "Latency", type: "bar", labels: ["A", "B"], values: [5, 8], unit: "ms" };
  const compute = { view: "compute", title: "Cost", nodes: [
    { id: "n", kind: "parameter", title: "Count", min: 1, max: 10, step: 1, value: 3 },
    { id: "p", kind: "constant", title: "Price", value: 2 },
    { id: "t", kind: "calculate", title: "Total", op: "multiply", left: "n", right: "p" },
  ] };
  const table = { view: "table", title: "Samples", columns: ["Name", "Result"], rows: [["Test", "Pass"]] };
  const content = ["Shown below", ...[chart, compute, table].flatMap(answer => ["```present_canvas", JSON.stringify(answer), "```"]),
    "End of reply"].join("\n");
  const blocks = [{ id: 1, type: "user", turnId: "v", content: "/visualize compare" },
    { id: 2, type: "agent", turnId: "v", visibility: "assistant_final", content }];
  await page.evaluate(b => window.renderChat(b, "", true, false, "en"), blocks);
  await expect(page.getByTestId("user-command-pill")).toHaveText("visualize");
  const card = page.getByTestId("visualize-inline");
  await expect(card).toHaveCount(2);
  await expect(page.locator(".agent-message")).toHaveText(/Shown below.*Latency.*Cost.*Samples.*End of reply/s);
  await expect(page.locator(".agent-message table")).toContainText("Pass");
  await expect(page.getByTestId("open-canvas-answer")).toHaveCount(0);
  await page.getByRole("button", { name: "Line", exact: true }).tap();
  await expect(page.locator(".vz-chart-lines")).toBeVisible();
  await card.first().getByRole("button", { name: "Reset preview" }).tap();
  await expect(page.locator(".vz-chart-lines")).toHaveCount(0);
  await page.getByRole("slider", { name: "Count" }).press("ArrowRight");
  await expect(card.last().locator("output").last()).toHaveText("8");
  await card.last().getByTestId("visualize-quote").tap();
  assert.match(await page.evaluate(() => window.reuse), /Total.*8/);
  assert.ok(await card.evaluateAll(cards => cards.every(c => c.scrollWidth <= c.clientWidth && c.getBoundingClientRect().right <= innerWidth)));
  assert.deepEqual(errors, []);
});

test("phone Visualize scopes HTML to the original turn and never runs fragments, progress or ordinary examples", async t => {
  const { page, errors } = await mountTimeline(t);
  const body = ["## Demo", "```html", '<button id="go">Add</button><output id="value">2</output>',
    "<script>document.getElementById('go').addEventListener('click',()=>{document.getElementById('value').textContent='4'})</script>", "```"].join("\n");
  const final = { type: "agent", turnId: "v", visibility: "assistant_final", content: body };
  const blocks = [
    { id: 1, type: "user", turnId: "v", content: "/可视化 计算" },
    { ...final, id: 2, visibility: "assistant_update" },
    { ...final, id: 3, streaming: true },
    { ...final, id: 4, contentTruncated: true },
    { ...final, id: 5, content: body.slice(0, -3) },
    { id: 6, type: "user", turnId: "v", isGuidance: true, content: "continue" },
    { ...final, id: 7 },
    { id: 8, type: "user", turnId: "plain", content: "Show code" },
    { ...final, id: 9, turnId: "plain" },
  ];
  await page.evaluate(b => window.renderChat(b, "Demo", true), blocks);
  const preview = page.getByTestId("visualize-custom");
  await expect(preview).toHaveCount(1);
  await preview.scrollIntoViewIfNeeded();
  await expect(preview.locator("iframe")).toHaveAttribute("sandbox", "allow-scripts");
  await expect(preview).toHaveAttribute("data-ready", "true", { timeout: 10000 });
  const frame = preview.frameLocator("iframe");
  await frame.getByRole("button", { name: "Add" }).tap();
  await expect(frame.locator("output")).toHaveText("4");
  await page.getByTestId("visualize-quote").tap();
  assert.match(await page.evaluate(() => window.reuse), /value = "4"/);
  await expect(page.locator(".agent-message").last()).toContainText("getElementById");
  assert.deepEqual(errors, []);
});

test("a folded checklist stays folded when its anchor moves, and searching reveals the matching task", async t => {
  const { page, errors } = await mountTimeline(t);
  const turnId = "check";
  const show = (blocks, query = "", global = false) =>
    page.evaluate(args => window.renderChat(...args), [blocks, query, true, global, "en"]);
  const task = { id: "unit", text: "Validate " + "x".repeat(160), status: "running" };
  const taskProgress = { turnId, tasks: [task], isLive: true };
  const anchor = read(1, turnId);
  await show([{ ...anchor, taskProgress }]);
  const toggle = page.getByTestId("turn-task-list-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  const next = { type: "agent", id: 2, turnId, content: "The check failed.", visibility: "assistant_final",
    taskProgress: { ...taskProgress, turnStatus: "error", isLive: false } };
  await show([anchor, next]);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toContainText("1 failed");
  await show([{ ...anchor, taskProgress }, next], "validate");
  await expect(toggle).toHaveCount(1);
  await expect(page.getByTestId("turn-task-item")).toHaveAttribute("data-task-status", "failed");
  for (const width of [235, 320, 768]) {
    await page.setViewportSize({ width, height: 800 });
    assert.ok(await page.getByTestId("turn-task-item").evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await show([anchor, next], "", true);
  await expect(toggle).toHaveCount(0);
  await expect(page.getByText(next.content)).toBeVisible();
  assert.deepEqual(errors, []);
});

test("phone transcript folds reads, reveals search results and retains Markdown, file, Diff and message actions", async t => {
  const { page, errors } = await mountTimeline(t);
  const blocks = [
    { type: "user", id: 1, content: "检查 src/test2.ts" },
    ...Array.from({ length: 20 }, (_, i) => read(i + 2, "t")),
    { type: "tool", id: 22, turnId: "t", toolName: "write_file", target: "src/cart.ts", toolStatus: "executed",
      diff: { path: "src/cart.ts", added: 5, removed: 1, lines: [] } },
    { type: "agent", id: 23, turnId: "t", content: [
      "## 处理结果", "已修复 [购物车](/demo/src/cart.ts#L8)。", "",
      "| 操作 | 结果 |", "| --- | --- |", "| **测试** | 通过 |", "",
      "~~~ts", "const result = " + "1".repeat(180), "~~~",
      "[无权限](../x.ts) [危险](javascript:void) ![图片](https://invalid.example/image)",
    ].join("\n") },
  ];
  const show = (filter = "", files = true) => page.evaluate(args => window.renderChat(...args), [blocks, filter, files]);
  await show();
  const activity = page.getByRole("button", { name: /本轮活动/ });
  await expect(activity).toHaveCount(1);
  await expect(activity).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".timeline")).not.toContainText("File receipt");
  await expect(page.getByRole("heading", { name: "处理结果" })).toBeVisible();
  await expect(page.locator("table strong")).toHaveText("测试");
  await expect(page.locator(".md-root a, .md-root img")).toHaveCount(0);
  if (process.env.MAIN_REMOTE_CAPTURE_PREFIX) await page.screenshot({ path: process.env.MAIN_REMOTE_CAPTURE_PREFIX + "transcript.png" });
  await page.getByRole("button", { name: "购物车" }).click();
  await page.locator(".turn-diff").click();
  await page.getByRole("button", { name: "从此处分叉" }).click();
  await page.getByRole("button", { name: "将文字加入草稿" }).click();
  assert.deepEqual(await page.evaluate(() => [window.opened, window.diff, window.fork, window.reuse]),
    ["src/cart.ts", 22, "t", blocks[0].content]);
  await activity.click();
  await expect(page.locator(".activity-step")).toHaveCount(2);
  await expect(page.getByText("File receipt 7", { exact: true })).toBeHidden();
  await page.locator(".activity-step summary").first().click();
  await expect(page.getByText("File receipt 7", { exact: true })).toBeVisible();
  await activity.click();
  await show("receipt 17");
  await expect(page.getByText("File receipt 17", { exact: true })).toBeVisible();
  await expect(page.locator(".activity-evidence")).toHaveCount(1);
  await show("", false);
  await expect(page.locator(".timeline .message-file")).toHaveCount(0);
  const reply = page.locator(".agent-message");
  await expect(reply.locator(":scope > svg")).toHaveCount(0);
  for (const width of [235, 320, 768]) {
    await page.setViewportSize({ width, height: 800 });
    assert.ok(await page.locator(".timeline").evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.equal((await reply.locator(".chat-agent-content").boundingBox()).width, (await reply.boundingBox()).width);
  }
  assert.deepEqual(errors, []);
});

test("validation visual blocks group into one filmstrip card, match search, and open workspace originals", async t => {
  const thumb1 = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
  const thumb2 = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
  const blocks = [
    { type: "user", id: 1, turnId: "t-vis", content: "实现术语面板并截图" },
    { type: "tool", id: 2, turnId: "t-vis", toolName: "run_command", target: "node scripts/screenshot.mjs", toolStatus: "executed" },
    {
      type: "system", id: 3, turnId: "t-vis", variant: "validation_visual_capture", content: "",
      validationVisual: {
        id: "command_screenshot:c1:artifacts/glossary-panel.png",
        source: "command_screenshot", status: "captured", title: "glossary-panel.png",
        summary: "node scripts/screenshot.mjs · 152.4 KB",
        screenshotPath: "artifacts/glossary-panel.png",
        thumbnailDataUrl: thumb1,
        facts: [{ id: "exit_code", label: "退出码", value: "0", tone: "success" }],
      },
    },
    {
      type: "system", id: 4, turnId: "t-vis", variant: "validation_visual_capture", content: "",
      validationVisual: {
        id: "command_screenshot:c1:artifacts/glossary-panel-add.png",
        source: "command_screenshot", status: "captured", title: "glossary-panel-add.png",
        summary: "node scripts/screenshot.mjs · 122.7 KB",
        screenshotPath: "artifacts/glossary-panel-add.png",
        thumbnailDataUrl: thumb2,
        facts: [{ id: "exit_code", label: "退出码", value: "0", tone: "success" }],
      },
    },
    { type: "agent", id: 5, turnId: "t-vis", visibility: "assistant_final", content: "已生成两张截图。" },
  ];

  const rows = transcriptRows(blocks);
  const visualRows = rows.filter(r => r.kind === "visuals");
  assert.equal(visualRows.length, 1);
  assert.equal(visualRows[0].blocks.length, 2);

  const searched = transcriptRows(blocks, "glossary-panel-add");
  assert.equal(searched.filter(r => r.kind === "visuals")[0]?.blocks.length, 1);

  const { page, errors } = await mountTimeline(t);
  await page.evaluate(args => window.renderChat(...args), [blocks, "", true]);
  const card = page.getByTestId("remote-validation-visual");
  await expect(card).toHaveCount(1);
  await expect(card.getByTestId("remote-visual-filmstrip-item")).toHaveCount(2);
  await expect(card.locator(".visual-title")).toHaveText("glossary-panel-add.png");
  await card.getByTestId("remote-visual-filmstrip-item").first().click();
  await expect(card.locator(".visual-title")).toHaveText("glossary-panel.png");
  await card.getByTestId("remote-visual-open-original").click();
  assert.equal(await page.evaluate(() => window.opened), "artifacts/glossary-panel.png");
  assert.deepEqual(errors, []);
});

test("user messages render GFM Markdown safely, preserve newlines and dollar vars, and never overflow", async t => {
  const { page, errors } = await mountTimeline(t);
  const prompt = [
    "/可视化 绘制界面",
    "画面构成",
    "",
    "| 区域 | 内容 |",
    "| --- | --- |",
    "| 顶部 | **标题**与 `spring()` |",
    "",
    "检查 src/App.tsx，保留 $HOME、$skill-a 与 $skill-b",
    "保留 <button> 与 <script>alert(1)</script> 字面文本",
    "[危险](javascript:alert(1)) ![图片](https://invalid.example/pic.png)",
  ].join("\n");
  const blocks = [{ type: "user", id: 1, content: prompt }];
  await page.evaluate(args => window.renderChat(...args), [blocks, "", true]);

  const bubble = page.locator(".user-bubble");
  await expect(bubble.locator(".md-user-table table thead th")).toHaveText(["区域", "内容"]);
  await expect(bubble.locator(".md-user-table table tbody strong")).toHaveText("标题");
  await expect(bubble.locator(".md-user-table table tbody code")).toHaveText("spring()");
  await expect(bubble).toContainText("$HOME、$skill-a 与 $skill-b");
  await expect(bubble).toContainText("<button> 与 <script>alert(1)</script>");
  await expect(bubble.locator("script")).toHaveCount(0);
  await expect(bubble.locator("img")).toHaveCount(0);
  await expect(bubble.locator("a")).toHaveCount(0);

  const firstPara = bubble.locator(".md-root.md-user > p").first();
  await expect(firstPara.getByTestId("user-command-pill")).toHaveText("可视化");
  await expect(firstPara).toHaveText("可视化 绘制界面\n画面构成");
  assert.equal(await firstPara.evaluate(el => getComputedStyle(el).whiteSpace), "pre-wrap");

  await bubble.getByRole("button", { name: "App.tsx" }).click();
  await page.getByRole("button", { name: "将文字加入草稿" }).click();
  assert.deepEqual(await page.evaluate(() => [window.opened, window.reuse]), ["src/App.tsx", prompt]);

  for (const width of [235, 320, 768]) {
    await page.setViewportSize({ width, height: 800 });
    assert.ok(await page.locator(".timeline").evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await bubble.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  assert.deepEqual(errors, []);
});
