import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { parseCanvasDocument } = load("src/lib/canvasAnswerMarkdown.ts");
const { readStructure } = load("src/lib/canvasExperiments.ts");
const { analyzeStructure, structureText } = load("src/lib/canvasStructure.ts");
const { analyzeReview, jsTestCommand, reviewText } = load("src/lib/canvasStructureReview.ts");

test("readStructure accepts TS/JS domain and jsTestCommand matches Rust canonical format", () => {
  const fence = value => "```present_canvas\n" + JSON.stringify(value) + "\n```";
  const parsed = parseCanvasDocument(fence({ view: "structure", title: "TS", domain: "typescript", path: "src/app.ts" }), "en");
  assert.equal(parsed.blocks.length, 1);
  assert.equal(parsed.blocks[0].graph.nodes[0].domain, "typescript");
  assert.equal(parsed.blocks[0].graph.nodes[0].title, "TS/JS structure");

  const names = ["tests/b.test.mjs::suite > adds (1+2)", "tests/a.test.mjs::simple"];
  assert.equal(
    jsTestCommand("node:test", names),
    "node --test tests/a.test.mjs tests/b.test.mjs --test-name-pattern '^(?:adds \\(1\\+2\\)|simple|suite)$'",
  );
  assert.equal(
    jsTestCommand("vitest", names),
    "vitest run tests/a.test.mjs tests/b.test.mjs -t '^(?:simple|suite adds \\(1\\+2\\))$'",
  );
});

test("reviewText includes persisted failure summary for fresh failed TS tests", () => {
  const snap = {
    domain: "typescript",
    scope: "",
    editor: "node:test",
    capturedAt: 1000,
    revision: "a".repeat(64),
    assemblies: [],
    files: [
      { path: "math.mjs", assembly: null, digest: "1".repeat(64) },
      { path: "math.test.mjs", assembly: null, digest: "2".repeat(64) },
    ],
    types: [
      { file: 0, name: "math", namespace: "", arity: 0, kind: "module", line: 1, methods: [["add", 1]], methodHashes: ["h1"] },
      { file: 1, name: "math.test", namespace: "", arity: 0, kind: "module", line: 1, methods: [["fails", 3]], methodHashes: ["h2"], tests: [[0, 0]] },
    ],
    links: [[1, 0, "calls", 3, "fails", "add"]],
    skipped: 0,
    ambiguous: 0,
    truncated: false,
  };
  const req = {
    ...readStructure({ view: "structure", title: "TS", domain: "typescript", path: "math.mjs", review: true }, "en").nodes[0],
    snapshot: snap,
    focus: 0,
    method: "add",
    report: {
      revision: snap.revision,
      finishedAt: 1050,
      cases: { "math.test.mjs::fails": ["failed"] },
      summaries: { "math.test.mjs::fails": "AssertionError: 1 !== 2\nextra line" },
    },
  };
  const review = analyzeReview(req);
  assert.equal(review.failures, 1);
  assert.match(reviewText(req, "en", review), /AssertionError: 1 !== 2/);
  assert.match(structureText({ ...req, review: false }, analyzeStructure({ ...req, review: false }), "en"), /TS\/JS structure/);
});

function callBridge(workspace, cmd, args) {
  const raw = JSON.parse(execFileSync("src-tauri/target/debug/examples/runtime_tool_bridge", [], {
    input: JSON.stringify({ cmd, workspace, args }),
    encoding: "utf8",
    maxBuffer: 12 << 20,
  }));
  assert.equal(raw.ok, true, raw.error);
  return raw.body;
}

test("native bridge scans MAIN src/ and executes real node:test with failure summary", {
  skip: process.env.MAIN_NATIVE_TOOL_BRIDGE_TEST !== "1",
}, async t => {
  const repoSrc = callBridge(process.cwd(), "canvas_code_structure", { path: "src", domain: "typescript" });
  assert.equal(repoSrc.domain, "typescript");
  assert.ok(repoSrc.files.length >= 20);
  assert.ok(repoSrc.links.length >= 20);

  const root = await mkdtemp(join(tmpdir(), "main-ts-map-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "math.mjs"), "export const add = (a, b) => a + b;\n");
  await writeFile(
    join(root, "math.test.mjs"),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './math.mjs';\ntest('ok', () => { assert.equal(add(1, 2), 3); });\ntest('bad', () => { assert.equal(add(1, 2), 4); });\n",
  );
  const snap = callBridge(root, "canvas_code_structure", { path: "", domain: "typescript" });
  assert.equal(snap.editor, "node:test");
  const names = ["math.test.mjs::ok", "math.test.mjs::bad"];
  const res = callBridge(root, "canvas_run_js_tests", {
    path: "",
    revision: snap.revision,
    names,
    permissionApproval: { command: jsTestCommand("node:test", names), scope: "once", approvedAtMs: Date.now() },
    deadlineAt: Date.now() + 30_000,
  });
  assert.deepEqual(res.report.cases["math.test.mjs::ok"], ["passed"]);
  assert.deepEqual(res.report.cases["math.test.mjs::bad"], ["failed"]);
  assert.ok(res.report.summaries["math.test.mjs::bad"]);
});
