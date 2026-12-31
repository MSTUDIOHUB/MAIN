import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { access, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import fsSync from "node:fs";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const workspaceRoot = process.cwd();
const browserEvaluateScript = path.join(workspaceRoot, "scripts/browser_evaluate.mjs");
const tauriLibSource = fsSync.readFileSync(path.join(workspaceRoot, "src-tauri/src/lib.rs"), "utf8");

async function startServer(html) {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not expose a TCP port");
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

async function runBrowserEvaluate(input, cwd = workspaceRoot, script = browserEvaluateScript) {
  const child = spawn(process.execPath, [script], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(JSON.stringify(input));
  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  assert.equal(exitCode, 0, stderr);
  return JSON.parse(stdout);
}

test("browser evaluator keeps page diagnostics when a body-text wait times out on the page title", async (t) => {
  const server = await startServer("<!doctype html><title>MD Viewer</title><main id=app></main>");
  t.after(server.close);

  const result = await runBrowserEvaluate({
    url: server.url,
    waitForText: "MD Viewer",
    timeoutMs: 1000,
    screenshot: false,
  });

  assert.equal(result.status, 200);
  assert.equal(result.title, "MD Viewer");
  assert.equal(result.finalUrl, server.url);
  assert.match(result.error, /wait_for_text only searches document\.body text/);
  assert.match(result.error, /title check/);
  assert.ok(result.failureReasons.includes("validation_spec_error"));
  assert.equal(result.failureType, "validation_spec_error");
  assert.equal(result.validationSpecError.code, "body_text_matches_title_only");
  assert.equal(result.validationSpecError.phase, "wait_for_text");
  assert.equal(result.validationSpecError.expectedText, "MD Viewer");
  assert.match(result.failureFingerprint, /^browser-failure-/);
  assert.match(result.validationSpecError.fingerprint, /^validation-spec-/);
});

test("browser evaluator reports a stable missing-selector specification error with locator inventory", async (t) => {
  const buttons = Array.from({ length: 40 }, (_, index) =>
    `<button id="button-${index}" aria-label="Action ${index}">Action ${index}</button>`
  ).join("");
  const server = await startServer(`<!doctype html><title>Controls</title><main>${buttons}</main>`);
  t.after(server.close);

  const input = {
    url: server.url,
    actions: "click: #new-file-btn",
    timeoutMs: 1000,
    screenshot: false,
  };
  const first = await runBrowserEvaluate(input);
  const second = await runBrowserEvaluate(input);

  for (const result of [first, second]) {
    assert.equal(result.ok, false);
    assert.ok(result.failureReasons.includes("validation_spec_error"));
    assert.equal(result.failureType, "validation_spec_error");
    assert.ok(result.failureReasons.includes("action_failed"));
    assert.equal(result.validationSpecError.code, "selector_not_found");
    assert.equal(result.validationSpecError.selector, "#new-file-btn");
    assert.equal(result.failedAction.kind, "click");
    assert.equal(result.failedAction.selector, "#new-file-btn");
    assert.equal(result.failedAction.actionFingerprint, result.validationSpecError.actionFingerprint);
    assert.equal(result.failedAction.selectorFingerprint, result.validationSpecError.selectorFingerprint);
    assert.ok(result.interactiveElements.length > 0);
    assert.ok(result.interactiveElements.length <= 32);
    assert.ok(result.interactiveElements.some((element) =>
      element.selectorCandidates.includes("#button-0")
    ));
    assert.equal(result.renderDiagnostics.interactiveElementInventoryTruncated, true);
    assert.match(result.failureSummary, /Inspect interactiveElements/);
  }

  assert.equal(first.failureFingerprint, second.failureFingerprint);
  assert.equal(first.failedAction.actionFingerprint, second.failedAction.actionFingerprint);
  assert.equal(first.failedAction.selectorFingerprint, second.failedAction.selectorFingerprint);
});

test("browser evaluator reports an unreachable local service before page assertions run", async () => {
  const server = await startServer("<!doctype html><main>temporary</main>");
  const unavailableUrl = server.url;
  await server.close();

  const result = await runBrowserEvaluate({
    url: unavailableUrl,
    timeoutMs: 1000,
    screenshot: false,
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.failureReasons, ["browser_service_not_ready"]);
  assert.equal(result.failureType, "browser_service_not_ready");
  assert.equal(result.failureReasons.includes("blank_page"), false);
  assert.equal(result.navigationCompleted, false);
  assert.equal(result.validationSpecError, null);
  assert.match(result.error, /ERR_CONNECTION_REFUSED|ECONNREFUSED/);
});

test("a packaged browser runtime missing its Playwright module reports not-ready before navigation", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "main-missing-browser-runtime-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const scripts = path.join(directory, "scripts");
  const runtime = path.join(directory, "browser-runtime", "runtime");
  await Promise.all([mkdir(scripts), mkdir(runtime, { recursive: true })]);
  const script = path.join(scripts, "browser_evaluate.mjs");
  await Promise.all([cp(browserEvaluateScript, script), writeFile(path.join(runtime, "manifest.json"), "{}")]);
  const result = await runBrowserEvaluate({ url: "http://127.0.0.1:1", checks: "text: Ready", screenshot: false }, directory, script);
  assert.equal(result.ok, false);
  assert.equal(result.failureType, "browser_runtime_unavailable");
  assert.equal(result.navigationCompleted, false);
  assert.deepEqual(result.assertions, []);
});

test("an on_demand packaged browser runtime launches via cached or system Chromium without bundling Chromium", async (t) => {
  const server = await startServer("<!doctype html><title>OnDemand</title><main id=app>OnDemand Ready</main>");
  const directory = await mkdtemp(path.join(os.tmpdir(), "main-on-demand-browser-runtime-"));
  t.after(server.close);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const scripts = path.join(directory, "scripts");
  const runtime = path.join(directory, "browser-runtime", "runtime");
  await Promise.all([mkdir(scripts), mkdir(runtime, { recursive: true })]);
  const script = path.join(scripts, "browser_evaluate.mjs");
  await Promise.all([
    cp(browserEvaluateScript, script),
    fsSync.promises.symlink(path.join(workspaceRoot, "node_modules", "playwright-core"), path.join(runtime, "playwright-core"), "dir"),
    writeFile(path.join(runtime, "manifest.json"), JSON.stringify({ mode: "on_demand", revision: "1217", platforms: [] })),
  ]);
  const result = await runBrowserEvaluate(
    { url: server.url, waitForText: "OnDemand Ready", checks: "selector: #app;;title: OnDemand", timeoutMs: 2500, screenshot: false },
    directory,
    script,
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 200);
  assert.equal(result.title, "OnDemand");

  // Bundled manifest without the packaged Chromium executable still fails closed.
  await writeFile(path.join(runtime, "manifest.json"), JSON.stringify({ mode: "bundled", revision: "1217", platforms: [] }));
  const missingBundled = await runBrowserEvaluate(
    { url: server.url, checks: "text: OnDemand Ready", timeoutMs: 2500, screenshot: false },
    directory,
    script,
  );
  assert.equal(missingBundled.ok, false);
  assert.equal(missingBundled.failureType, "browser_runtime_unavailable");
  assert.equal(missingBundled.navigationCompleted, false);
});

test("browser evaluator completes a DOM validation without a title/body mismatch", async (t) => {
  const server = await startServer("<!doctype html><title>Ready</title><main id=app>Ready</main>");
  t.after(server.close);

  const result = await runBrowserEvaluate({
    url: server.url,
    waitForText: "Ready",
    checks: "selector: #app;;title: Ready",
    timeoutMs: 2500,
    screenshot: false,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 200);
  assert.equal(result.title, "Ready");
  assert.equal(result.assertions.length, 2);
});

test("browser evaluator causally links an action, DOM state change, and post-action assertion", async (t) => {
  const server = await startServer([
    "<!doctype html><title>Actions</title>",
    "<button id=new-btn>New</button><main id=status>Existing</main>",
    "<script>document.querySelector('#new-btn').addEventListener('click', () => { document.querySelector('#status').textContent = 'Untitled'; });</script>",
  ].join(""));
  t.after(server.close);

  const result = await runBrowserEvaluate({
    url: server.url,
    actions: "click: #new-btn",
    checks: "text: Untitled;;no_console_errors",
    timeoutMs: 2500,
    screenshot: false,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.actions[0].id, "action-1");
  assert.equal(result.actions[0].stateChanged, true);
  assert.equal(result.actions[0].effectStateChanged, true);
  assert.ok(result.actions[0].changedFields.includes("bodyText"));
  assert.ok(result.actions[0].effectChangedFields.includes("bodyText"));
  assert.equal(result.assertions[0].afterActionId, "action-1");
  assert.equal(result.assertions[0].beforePassed, false);
  assert.equal(result.assertions[0].changedAfterAction, true);
  assert.equal(result.assertions[0].causallyLinked, true);
  assert.equal(result.assertions[0].passed, true);
});

test("browser evaluator validates independent New Theme and Mode interactions", async (t) => {
  const server = await startServer([
    "<!doctype html><title>MD Viewer controls</title>",
    "<button id=new-btn>New</button><button id=theme-btn>Theme</button><button id=mode-btn>Mode</button>",
    "<main id=document-state>Existing</main><section id=editor-state>Preview</section>",
    "<script>",
    "document.querySelector('#new-btn').addEventListener('click', () => { document.querySelector('#document-state').textContent = 'Untitled'; });",
    "document.querySelector('#theme-btn').addEventListener('click', () => { document.body.classList.add('dark'); });",
    "document.querySelector('#mode-btn').addEventListener('click', () => { document.querySelector('#editor-state').classList.add('active'); });",
    "</script>",
  ].join(""));
  t.after(server.close);

  const result = await runBrowserEvaluate({
    url: server.url,
    actions: "click: #new-btn;;click: #theme-btn;;click: #mode-btn",
    checks: "text: Untitled;;selector: body.dark;;selector: #editor-state.active;;no_console_errors",
    timeoutMs: 2500,
    screenshot: false,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.actions.map((action) => action.id), ["action-1", "action-2", "action-3"]);
  assert.equal(result.actions.every((action) => action.effectStateChanged === true), true);
  assert.deepEqual(
    result.assertions.slice(0, 3).map((assertion) => assertion.afterActionId),
    ["action-1", "action-2", "action-3"],
  );
  assert.equal(result.assertions.every((assertion) => assertion.passed === true), true);
  assert.equal(result.pageErrors.length, 0);
  assert.equal(result.consoleErrors.length, 0);
});

test("browser evaluator separates an input's native value change from a business effect", async (t) => {
  const server = await startServer([
    "<!doctype html><title>Native input</title>",
    "<input id=name required><main id=status>Ready</main>",
  ].join(""));
  t.after(server.close);

  const result = await runBrowserEvaluate({
    url: server.url,
    actions: "fill: #name => Ada",
    checks: "selector: #name:valid",
    timeoutMs: 2500,
    screenshot: false,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.actions[0].stateChanged, true);
  assert.deepEqual(result.actions[0].nativeChangedFields, ["target.value"]);
  assert.equal(result.actions[0].effectStateChanged, false);
  assert.equal(result.assertions[0].beforePassed, false);
  assert.equal(result.assertions[0].changedAfterAction, true);
  assert.equal(result.assertions[0].causallyLinked, false);
});

test("an unrelated asynchronous DOM change cannot promote a pre-existing assertion", async (t) => {
  const server = await startServer([
    "<!doctype html><title>Unrelated change</title>",
    "<button id=run>Run</button><main id=status>Ready</main><aside id=clock>0</aside>",
    "<script>document.querySelector('#run').addEventListener('click', () => { setTimeout(() => { document.querySelector('#clock').textContent = '1'; }, 5); });</script>",
  ].join(""));
  t.after(server.close);

  const result = await runBrowserEvaluate({
    url: server.url,
    actions: "click: #run;;wait: 30",
    checks: "text: Ready",
    timeoutMs: 2500,
    screenshot: false,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.actions[0].effectStateChanged, true);
  assert.equal(result.assertions[0].beforePassed, true);
  assert.equal(result.assertions[0].changedAfterAction, false);
  assert.equal(result.assertions[0].causallyLinked, false);
  assert.equal(result.assertions[0].afterActionId, null);
});

test("identical initial views do not prove a switch, a verified transition supplies its own evidence", async (t) => {
  const server = await startServer('<!doctype html><button id="switch">Change view</button><main id="initial">Default view</main>' +
    '<main id="other" hidden>Other view</main><script>document.querySelector("button").onclick=()=>{' +
    'document.querySelector("#initial").hidden=true;document.querySelector("#other").hidden=false}</script>');
  const workspace = await mkdtemp(path.join(os.tmpdir(), "main-view-switch-"));
  t.after(server.close);
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const load = createTsModuleLoader({
    "../../utils/imageUtils": { createPersistedImageThumbnail: async () => null },
    "../../lib/ipc": { readWorkspaceImage: async file =>
      "data:image/png;base64," + fsSync.readFileSync(path.join(workspace, file)).toString("base64") },
  });
  const { captureRuntimeV2ValidationVisual } = load("src/store/runtime/executionValidationVisual.ts");
  const { toolCompletionFor } = load("src/store/runtime/executionEvidence.ts");
  const live = load("src/store/runtime/executionTypes.ts").createRuntimeV2LiveExecutionState();
  const ports = { context: { runWorkspace: workspace, phaseLanguage: "en" }, live, now: Date.now };
  async function run(id, actions, checks) {
    const args = { url: server.url, actions, checks, timeoutMs: 5000 };
    const output = await runBrowserEvaluate(args, workspace);
    assert.equal(output.ok, true, JSON.stringify(output));
    const command = { kind: "execute_validation", run: {}, idempotencyKey: id, payload: { arguments: args } };
    assert.equal(await captureRuntimeV2ValidationVisual(ports, command, "browser_evaluate", output, new AbortController().signal, args), true);
    const receipt = toolCompletionFor(ports, command, "browser_evaluate", args, args.url, output, "succeeded");
    assert.equal(receipt.passed, true);
    return { ...receipt, frame: live.validationVisualCapture.evidence };
  }
  const first = await run("first", "", "visible: #initial");
  const repeated = await run("second", "", "visible: #initial");
  const switched = await run("third", "click: #switch", "visible: #other");
  assert.notEqual(first.frame.screenshotPath, repeated.frame.screenshotPath);
  assert.equal(first.frame.imageDigest, repeated.frame.imageDigest);
  assert.notEqual(first.frame.imageDigest, switched.frame.imageDigest);
  assert.deepEqual(repeated.observations, { captured: true, rendered: true });
  assert.deepEqual(switched.observations, { captured: true, rendered: true, postAction: true });
});

test("browser evaluator captures a screenshot by default and rejects a blank app shell", async (t) => {
  const server = await startServer("<!doctype html><title>Blank</title><main id=app></main>");
  const tempWorkspace = await mkdtemp(path.join(os.tmpdir(), "main-browser-evaluate-"));
  t.after(server.close);
  t.after(() => rm(tempWorkspace, { recursive: true, force: true }));

  const result = await runBrowserEvaluate({
    url: server.url,
    timeoutMs: 2500,
  }, tempWorkspace);

  assert.equal(result.ok, false);
  assert.equal(result.blankPage, true);
  assert.ok(result.failureReasons.includes("blank_page"));
  assert.match(result.failureSummary, /blank_page/);
  assert.match(result.screenshotPath, /^\.MAIN\/browser-validation\/browser-\d+-\d+\.png$/);
  await access(path.join(tempWorkspace, result.screenshotPath));
});

test("browser evaluator short-circuits body waits after a page runtime error and preserves evidence", async (t) => {
  const server = await startServer([
    "<!doctype html><title>Broken</title><main id=app></main>",
    "<script>document.querySelector('#missing').onclick = () => {};</script>",
  ].join(""));
  const tempWorkspace = await mkdtemp(path.join(os.tmpdir(), "main-browser-error-"));
  t.after(server.close);
  t.after(() => rm(tempWorkspace, { recursive: true, force: true }));

  const result = await runBrowserEvaluate({
    url: server.url,
    waitForText: "never appears",
    timeoutMs: 10_000,
  }, tempWorkspace);

  assert.equal(result.ok, false);
  assert.ok(result.failureReasons.includes("page_error"));
  assert.match(result.failureSummary, /Cannot set properties of null|Cannot set property/);
  assert.ok(result.durationMs < 5000, `runtime error should stop the wait early, got ${result.durationMs}ms`);
  assert.match(result.screenshotPath, /^\.MAIN\/browser-validation\/browser-\d+-\d+\.png$/);
  await access(path.join(tempWorkspace, result.screenshotPath));
});

test("blocking browser and finite command processes stay off the Tauri UI thread", () => {
  for (const [command, operation] of [
    ["browser_evaluate", "run_browser_evaluate_with_optional_server"],
    ["run_command", "run_shell_command_with_access_and_roots"],
  ]) {
    const start = tauriLibSource.indexOf(`async fn ${command}(`);
    const end = tauriLibSource.indexOf("\n}", start);
    assert.ok(start >= 0 && end > start, command);
    const body = tauriLibSource.slice(start, end);
    const worker = body.match(/tauri::async_runtime::spawn_blocking\(move \|\| \{([\s\S]*?)\n    \}\)/);
    assert.ok(worker && worker[1].includes(operation + "("), `${operation} must run inside spawn_blocking`);
  }
});

function createSilentWavDataUri() {
  const sampleRate = 8000;
  const numSamples = 800; // 0.1s
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  return `data:audio/wav;base64,${buf.toString("base64")}`;
}

test("browser evaluator supports hover, right_click, dblclick, drag, geometry checks, and interactive rect", async (t) => {
  const server = await startServer([
    "<!doctype html><title>Rich interactions</title><style>",
    "body{margin:0;font-family:sans-serif}",
    "#row{position:absolute;left:40px;top:40px;width:200px;height:36px;background:#eee}",
    "#menu{display:none;position:absolute;left:48px;top:78px;width:120px;height:60px;background:#ccc}",
    "#panel{position:absolute;left:600px;top:40px;width:200px;height:120px;background:#ddd}",
    "#handle{position:absolute;left:0;top:0;width:12px;height:120px;background:#999;cursor:ew-resize}",
    "#drop-src{position:absolute;left:40px;top:240px;width:60px;height:40px;background:#bbf}",
    "#drop-dst{position:absolute;left:180px;top:240px;width:80px;height:60px;background:#bfb}",
    "#offscreen{position:absolute;left:3000px;top:40px;width:40px;height:40px}",
    "</style>",
    "<div id=row>Row</div><div id=menu>Context Menu</div>",
    "<div id=hover-out>idle</div><div id=dbl-out>single</div><div id=drop-out>waiting</div>",
    "<div id=panel><div id=handle></div></div>",
    "<div id=drop-src>Src</div><div id=drop-dst>Dst</div><div id=offscreen>Off</div>",
    "<script>",
    "const row=document.querySelector('#row'),menu=document.querySelector('#menu');",
    "row.addEventListener('mouseenter',()=>{document.querySelector('#hover-out').textContent='hovered';});",
    "row.addEventListener('contextmenu',(e)=>{e.preventDefault();menu.style.display='block';});",
    "row.addEventListener('dblclick',()=>{document.querySelector('#dbl-out').textContent='doubled';});",
    "const handle=document.querySelector('#handle'),panel=document.querySelector('#panel');",
    "let dragStart=null,startW=200;",
    "handle.addEventListener('mousedown',(e)=>{dragStart=e.clientX;startW=panel.getBoundingClientRect().width;});",
    "window.addEventListener('mousemove',(e)=>{if(dragStart===null)return;panel.style.width=(startW+(dragStart-e.clientX))+'px';});",
    "window.addEventListener('mouseup',()=>{dragStart=null;});",
    "const src=document.querySelector('#drop-src'),dst=document.querySelector('#drop-dst');",
    "let dragging=false;",
    "src.addEventListener('mousedown',()=>{dragging=true;});",
    "dst.addEventListener('mouseup',()=>{if(dragging){document.querySelector('#drop-out').textContent='dropped';dragging=false;}});",
    "</script>",
  ].join(""));
  t.after(server.close);

  const result = await runBrowserEvaluate({
    url: server.url,
    actions: [
      "hover: #row",
      "right_click: #row",
      "dblclick: #row",
      "drag: #handle => -60,0",
      "drag: #drop-src => #drop-dst",
    ].join("\n"),
    checks: [
      "text: hovered",
      "visible: #menu",
      "near: #menu => #row, 40",
      "in_viewport: #menu",
      "text: doubled",
      "rect_changed: #panel",
      "text: dropped",
      "no_console_errors",
    ].join("\n"),
    timeoutMs: 5000,
    screenshot: false,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.assertions.every((a) => a.passed === true), true, JSON.stringify(result.assertions));
  assert.equal(result.assertions.find((a) => a.kind === "visible")?.causallyLinked, true);
  assert.equal(result.assertions.find((a) => a.kind === "rect_changed")?.beforePassed, false);
  assert.equal(result.assertions.find((a) => a.kind === "rect_changed")?.changedAfterAction, true);

  const negative = await runBrowserEvaluate({
    url: server.url,
    actions: "right_click: #row",
    checks: "hidden: #menu;;in_viewport: #offscreen;;near: #menu => #drop-dst, 40",
    timeoutMs: 4000,
    screenshot: false,
  });
  assert.equal(negative.ok, false);
  assert.equal(negative.assertions.every((a) => a.passed === false), true, JSON.stringify(negative.assertions));

  const rectCheck = await startServer("<!doctype html><button id=go style='margin:10px;width:80px;height:30px'>Go</button>");
  t.after(rectCheck.close);
  const inspected = await runBrowserEvaluate({ url: rectCheck.url, timeoutMs: 3000, screenshot: false });
  const btn = inspected.interactiveElements.find((el) => el.id === "go");
  assert.ok(btn?.rect && Number.isInteger(btn.rect.x) && btn.rect.width >= 78 && btn.rect.height >= 28, JSON.stringify(btn));
});

test("browser evaluator validates media_ready on valid and broken audio sources", async (t) => {
  const wavUri = createSilentWavDataUri();
  const server = await startServer(
    `<!doctype html><title>Audio test</title><main>Audio Player</main><audio id=good preload=metadata src="${wavUri}"></audio><audio id=bad preload=metadata src="/missing.wav"></audio>`,
  );
  t.after(server.close);

  const good = await runBrowserEvaluate({
    url: server.url,
    checks: "media_ready: #good",
    failOnConsoleError: false,
    timeoutMs: 4000,
    screenshot: false,
  });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.assertions[0].passed, true);

  const bad = await runBrowserEvaluate({
    url: server.url,
    checks: "media_ready: #bad",
    failOnConsoleError: false,
    timeoutMs: 4000,
    screenshot: false,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.assertions[0].passed, false);
});
