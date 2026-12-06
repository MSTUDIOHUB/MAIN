import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const [directory, ...expectedPlatforms] = process.argv.slice(2);
if (!directory) throw new Error("Usage: node scripts/smoke-browser-runtime.mjs <packaged resource directory> [platforms...]");
const resources = path.resolve(directory);
const runtime = path.join(resources, "browser-runtime", "runtime");
const script = path.join(resources, "scripts", "browser_evaluate.mjs");
const manifest = JSON.parse(await readFile(path.join(runtime, "manifest.json"), "utf8"));
const isOnDemand = manifest.mode === "on_demand";
const platform = `${process.platform}-${process.arch}`;
let node = process.execPath;
if (isOnDemand) {
  assert.ok((await stat(path.join(runtime, "playwright-core", "index.mjs"))).isFile(), "on_demand runtime must ship playwright-core");
} else {
  if (expectedPlatforms.length) assert.deepEqual([...manifest.platforms].sort(), [...expectedPlatforms].sort());
  assert.ok(manifest.platforms.includes(platform), `The artifact lacks its host browser runtime for ${platform}`);
  for (const target of manifest.platforms) {
    const windows = target.startsWith("win32");
    const binDir = path.join(runtime, target);
    assert.ok((await stat(path.join(binDir, windows ? "node.exe" : "node"))).isFile());
    assert.ok((await stat(path.join(binDir, "chromium", windows ? "chrome-headless-shell.exe" : "chrome-headless-shell"))).isFile());
  }
  node = path.join(runtime, platform, process.platform === "win32" ? "node.exe" : "node");
  const { stdout } = await promisify(execFile)(node, ["--version"], { timeout: 10_000 });
  assert.equal(stdout.trim(), `v${manifest.nodeVersion}`);
}

const workspace = await mkdtemp(path.join(tmpdir(), "main-packaged-browser-smoke-"));
const server = createServer((_request, response) => {
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end([
    '<!doctype html><button id="restart">Restart</button><input id="game" aria-label="Game controls"><p id="state">Game over</p>',
    '<script>const restart = () => document.querySelector("#state").textContent = "Ready";',
    'document.querySelector("#restart").onclick = restart;',
    'document.querySelector("#game").onkeydown = event => { if (event.key === "Enter") restart(); };</script>',
  ].join(""));
});

function evaluate(url, actions = "click: #restart", checks = "text: Ready", fixtureScript = script) {
  return new Promise((resolve, reject) => {
    const child = spawn(node, [fixtureScript], {
      cwd: workspace,
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: path.join(workspace, "no-host-browser-cache") },
      stdio: ["pipe", "pipe", "pipe"],
      timeout: isOnDemand ? 120_000 : 30_000,
    });
    let result = "";
    let diagnostics = "";
    child.stdout.on("data", (chunk) => { result += chunk; });
    child.stderr.on("data", (chunk) => { diagnostics += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        assert.equal(code, 0, diagnostics);
        resolve(JSON.parse(result));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify({ url, actions, checks, screenshot: false, timeoutMs: 8_000 }));
  });
}

try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  for (const action of ["click: #restart", "press: #game => Enter"]) {
    const result = await evaluate(url, action);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.assertions[0].beforePassed, false);
    assert.equal(result.assertions[0].causallyLinked, true);
  }
  const negative = await evaluate(url, "click: #restart", "text: Missing result");
  assert.equal(negative.ok, false);
  assert.equal(negative.failureType, "assertion_failed");
  assert.equal(negative.navigationCompleted, true);

  const incompleteResources = path.join(workspace, "incomplete-resources");
  const incompleteScript = path.join(incompleteResources, "scripts", "browser_evaluate.mjs");
  const incompleteRuntime = path.join(incompleteResources, "browser-runtime", "runtime");
  await Promise.all([
    mkdir(path.dirname(incompleteScript), { recursive: true }),
    mkdir(incompleteRuntime, { recursive: true }),
  ]);
  await Promise.all([
    cp(script, incompleteScript),
    writeFile(path.join(incompleteRuntime, "manifest.json"), "{}"),
  ]);
  const missingRuntime = await evaluate(url, "click: #restart", "text: Ready", incompleteScript);
  assert.equal(missingRuntime.ok, false);
  assert.equal(missingRuntime.failureType, "browser_runtime_unavailable");
  assert.equal(missingRuntime.navigationCompleted, false);
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  const unavailable = await evaluate(url);
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.failureType, "browser_service_not_ready");
  assert.equal(unavailable.navigationCompleted, false);
  console.log(`Packaged Chromium verified for ${platform} (Playwright ${manifest.playwrightVersion}, shell ${manifest.revision})`);
} finally {
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await rm(workspace, { recursive: true, force: true });
}
