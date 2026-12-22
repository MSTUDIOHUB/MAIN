import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const fixture = path.resolve("tests/fixtures/runtime-comparison/editor");

// Chromium runs the actual project modules. Only the desktop picker and
// its narrow two-path file bridge are simulated. Verify bytes out of band.
async function exerciseEditor(page: Page, project: string, main?: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "main-editor-"));
  const original = path.join(dir, "original.md");
  const copy = path.join(dir, "另存.md");
  const start = "# " + randomUUID(), edited = start + "\n编辑", fresh = "New " + randomUUID();
  await writeFile(original, start);
  const paths = [original, copy];
  let nextOpen: string | null = original, nextSave: string | null = null;
  const actions: string[] = [];
  const check = (file: string) => {
    if (!paths.includes(file)) throw Error("outside editor fixture");
    return file;
  };
  try {
    await page.exposeFunction("pickOpen", () => { actions.push("open"); return nextOpen; });
    await page.exposeFunction("pickSave", () => { actions.push("save"); return nextSave; });
    await page.exposeFunction("readText", (file: string) => readFile(check(file), "utf8"));
    await page.exposeFunction("writeText", async (file: string, body: string) => {
      if (typeof body !== "string" || body.length > 4096) throw Error("unexpected editor payload");
      await writeFile(check(file), body);
      actions.push("write");
    });
    await page.addInitScript(() => {
      const host = window as any;
      host.desktop = { pickOpen: host.pickOpen, pickSave: host.pickSave, readText: host.readText, writeText: host.writeText };
    });
    const root = await realpath(project);
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://editor.test" || !/^\/(?:index\.html|src\/[\w./-]+\.js)$/.test(url.pathname)) return route.abort();
      const file = await realpath(path.join(root, url.pathname)).catch(() => "");
      if (!file.startsWith(root + path.sep)) return route.abort();
      return route.fulfill({ contentType: file.endsWith("html") ? "text/html" : "application/javascript",
        body: main !== undefined && url.pathname === "/src/main.js" ? main : await readFile(file) });
    });
    page.setDefaultTimeout(2500);
    const editor = page.locator("#editor");
    const click = async (id: string) => {
      await page.locator("#btn-" + id).click();
      // Let picker callbacks settle, including handlers for a cancelled dialog.
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    };
    const url = "http://editor.test/index.html";
    await page.goto(url);
    await click("open");
    await expect(editor).toHaveValue(start, { timeout: 1200 });
    await editor.fill(edited);
    nextOpen = null;
    await click("open");
    await expect(editor).toHaveValue(edited);
    expect(actions).toEqual(["open", "open"]);
    expect(await readFile(original, "utf8")).toBe(start);
    await click("save");
    await expect.poll(() => readFile(original, "utf8")).toBe(edited);
    await click("new");
    await expect(editor).toHaveValue("");
    await editor.fill(fresh);
    await click("save");
    expect(await readFile(original, "utf8")).toBe(edited);
    await expect(editor).toHaveValue(fresh);
    expect(actions).toEqual(["open", "open", "write", "save"]);
    nextSave = copy;
    await click("save");
    await expect.poll(() => readFile(copy, "utf8").catch(() => null)).toBe(fresh);
    expect(await readFile(original, "utf8")).toBe(edited);
    await page.reload();
    nextOpen = copy;
    await click("open");
    await expect(editor).toHaveValue(fresh);
    expect(actions).toEqual(["open", "open", "write", "save", "save", "write", "open"]);
  } finally {
    await page.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const working = [
  'import { files } from "./files.js";',
  'let path; const body = document.querySelector("#editor");',
  'document.querySelector("#btn-open").onclick = async () => { const p = await files.open(); if (p) { body.value = await files.read(p); path = p; } };',
  'document.querySelector("#btn-new").onclick = () => { path = null; body.value = ""; };',
  'document.querySelector("#btn-save").onclick = async () => { path ||= await files.saveAs(); if (path) await files.write(path, body.value); };',
].join("\n");

test("editor oracle accepts bytes reopened in a new page", async ({ page }) => exerciseEditor(page, fixture, working));
for (const [name, code] of [
  ["inert buttons", undefined],
  ["success text without write", working.replace("await files.write(path, body.value)", 'document.querySelector("#status").textContent = "Saved"')],
  ["overwriting the original on cancel", working.replace("path = null;", "")],
] as const) {
  test("editor oracle catches " + name, async ({ page }) => {
    await expect(exerciseEditor(page, fixture, code)).rejects.toThrow();
  });
}

test("check the submitted editor workspace", async ({ page }) => {
  test.skip(!process.env.RUNTIME_EDITOR_WORKSPACE);
  await exerciseEditor(page, process.env.RUNTIME_EDITOR_WORKSPACE!);
});

const cases = ["DestroyedBricksCanDropOrLeaveNoPickup", "FallingPickupRequiresThePaddleAndLeavesExactlyThreeBalls",
  "LosingTheOriginalBallDoesNotEndMultiball", "RestartRestoresTheBoardScoreAndOneIdleBall"];
async function inspectPlayMode(page: Page, xml: string) {
  return page.evaluate(({ cases, xml }) => {
    const document = new DOMParser().parseFromString(xml, "application/xml");
    const found = [...document.querySelectorAll("test-case")];
    if (document.documentElement.nodeName !== "test-run" || document.querySelector("parsererror") || found.length !== cases.length) return null;
    return cases.map(name => {
      const matches = found.filter(el => el.getAttribute("fullname") === "TestCliComparison.MultiballAcceptance." + name);
      return matches.length === 1 ? matches[0].getAttribute("result") : null;
    });
  }, { cases, xml });
}

test("Unity oracle distinguishes missing, duplicate, skipped and failed cases", async ({ page }) => {
  const report = (names: string[]) => "<test-run>" + names.map(name =>
    '<test-case fullname="TestCliComparison.MultiballAcceptance.' + name + '" result="Passed"/>').join("") + "</test-run>";
  expect(await inspectPlayMode(page, report(cases))).toEqual(cases.map(() => "Passed"));
  for (const xml of [report(cases.slice(1)), report([cases[1], ...cases.slice(1)]),
    report(cases).replace("Passed", "Skipped"), report(cases).replace("Passed", "Failed"), "<test-run>"]) {
    expect(await inspectPlayMode(page, xml)).not.toEqual(cases.map(() => "Passed"));
  }
});

test("check fresh Play Mode XML from a disposable comparison", async ({ page }) => {
  const file = process.env.RUNTIME_UNITY_XML;
  test.skip(!file);
  const started = Number(process.env.RUNTIME_UNITY_STARTED_MS);
  expect(started).toBeGreaterThan(0);
  expect((await stat(file!)).mtimeMs).toBeGreaterThanOrEqual(started);
  const xml = await readFile(file!, "utf8");
  expect(await inspectPlayMode(page, xml)).toEqual(cases.map(() => "Passed"));
  expect(await page.evaluate(xml => new DOMParser().parseFromString(xml, "application/xml")
    .documentElement.getAttribute("result"), xml)).toBe("Passed");
});
