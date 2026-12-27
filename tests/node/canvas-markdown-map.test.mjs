import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { parseCanvasDocument } = load("src/lib/canvasAnswerMarkdown.ts");
const { readStructure, structureDiagram, expandedStructureIds } = load("src/lib/canvasExperiments.ts");
const { analyzeStructure, followCall, structureMatches, structureText, withStructure } = load("src/lib/canvasStructure.ts");
const { analyzeReview, reviewText } = load("src/lib/canvasStructureReview.ts");

const baseSnapshot = {
  domain: "markdown",
  scope: "docs",
  capturedAt: 1000,
  revision: "a".repeat(64),
  assemblies: [],
  files: [
    { path: "docs/guide.md", assembly: null, digest: "1".repeat(64) },
    { path: "docs/spec.md", assembly: null, digest: "2".repeat(64) },
    { path: "docs/orphan.md", assembly: null, digest: "3".repeat(64) },
    { path: "src/app.ts", assembly: null, digest: "4".repeat(64) },
  ],
  types: [
    {
      file: 0, name: "Architecture Guide", namespace: "", arity: 0, kind: "doc", line: 5,
      methods: [["Overview", 5], ["Details", 12]], methodHashes: ["h1", "h2"], tags: ["core", "design"],
    },
    {
      file: 1, name: "Spec", namespace: "", arity: 0, kind: "doc", line: 1,
      methods: [["Rules", 3]], methodHashes: ["s1"], tags: ["rules"],
    },
    {
      file: 2, name: "Orphan", namespace: "", arity: 0, kind: "doc", line: 1,
      methods: [], methodHashes: [], tags: [],
    },
    {
      file: 3, name: "app.ts", namespace: "", arity: 0, kind: "code", line: 1,
      methods: [], methodHashes: [], tags: [],
    },
  ],
  links: [
    [0, 1, "links", 7, "Overview", "Rules"],
    [0, 3, "references", 9, "Details", ""],
    [1, 3, "references", 5, "Rules", ""],
  ],
  brokenLinks: [
    { source: 0, line: 14, target: "./missing.md", reason: "missing_file" },
  ],
  skipped: 0,
  ambiguous: 0,
  truncated: false,
};

test("readStructure accepts Markdown domain and .md paths while rejecting invalid combinations", () => {
  const fence = value => "```present_canvas\n" + JSON.stringify(value) + "\n```";
  const parsed = parseCanvasDocument(fence({ view: "structure", title: "Docs", domain: "markdown", path: "docs", symbol: "Architecture Guide" }), "en");
  assert.equal(parsed.blocks.length, 1);
  assert.equal(parsed.blocks[0].graph.nodes[0].domain, "markdown");
  assert.equal(parsed.blocks[0].graph.nodes[0].title, "Document map");
  const mdPath = readStructure({ view: "structure", title: "Guide", path: "docs/guide.md" }, "zh").nodes[0];
  assert.equal(mdPath.title, "文档图谱");
  assert.equal(mdPath.includeExtras, false);
  for (const bad of [
    { domain: "markdown", path: "Assets/App.cs" },
    { domain: "csharp", path: "docs/guide.md" },
    { domain: "markdown", relation: "contracts" },
    { domain: "python" },
  ]) {
    assert.equal(parseCanvasDocument(fence({ view: "structure", title: "Bad", ...bad }), "en").blocks.length, 0, JSON.stringify(bad));
  }
});

test("Markdown map analyzes docs, code refs, orphans, broken links, tags, trail and unfolding", () => {
  const req = { ...readStructure({ view: "structure", title: "Docs", domain: "markdown", path: "docs/guide.md" }, "en").nodes[0] };
  const focused = { ...req, ...withStructure(req, baseSnapshot) };
  assert.equal(focused.focus, 0);
  assert.equal(focused.relation, "all");

  const overview = analyzeStructure({ ...focused, focus: undefined });
  assert.equal(overview.markdown, true);
  assert.equal(overview.docCount, 3);
  assert.equal(overview.codeCount, 1);
  assert.deepEqual(overview.orphanIds, [2]);
  assert.equal(overview.brokenLinks.length, 1);
  assert.match(structureText({ ...focused, focus: undefined }, overview, "zh"), /3 篇文档 · 3 条链接 · 1 个关联代码 · 1 处断链 · 1 篇孤立/);
  assert.match(structureText({ ...focused, focus: undefined }, overview, "zh"), /\[文件不存在\] docs\/guide\.md:14 → \.\/missing\.md/);

  // Tag & heading search (heading ranks above tag match on the same doc)
  assert.deepEqual(structureMatches(overview, "#design").map(m => m.id), [0]);
  assert.deepEqual(structureMatches(overview, "Rules").map(m => [m.id, m.method]), [[1, "Rules"], [1, undefined]]);

  // Filter: doc links vs code refs
  const view = analyzeStructure(focused);
  assert.equal(view.peers.length, 2);
  assert.deepEqual(analyzeStructure({ ...focused, relation: "calls" }).peers.map(p => p.id), [1]);
  assert.deepEqual(analyzeStructure({ ...focused, relation: "uses" }).peers.map(p => p.id), [3]);

  // Follow multi-hop link trail
  const toSpec = followCall(view, 0);
  assert.equal(toSpec.focus, 1);
  assert.equal(toSpec.method, "Rules");
  assert.deepEqual(toSpec.trail, [0]);
  const specView = analyzeStructure({ ...focused, ...toSpec });
  const diagram = structureDiagram(specView, 0, undefined, "en");
  assert.deepEqual(diagram.nodes.map(n => n.title), ["Spec · Rules", "app.ts", "Architecture Guide · Overview"]);
  assert.deepEqual(expandedStructureIds(diagram, structureDiagram(specView, 0, undefined, "en")), diagram.nodes.map(n => n.id));
});

test("Markdown review tracks section changes and flags docs referencing modified code files", () => {
  const after = structuredClone(baseSnapshot);
  after.revision = "b".repeat(64);
  after.capturedAt = 2000;
  after.files[3].digest = "9".repeat(64);
  after.types[0].methodHashes[1] = "h2-changed";

  const req = {
    ...readStructure({ view: "structure", title: "Docs", domain: "markdown", path: "docs", review: true }, "zh").nodes[0],
    snapshot: after,
    baseline: baseSnapshot,
  };
  const review = analyzeReview(req);
  assert.equal(review.failures, null);
  assert.deepEqual(review.affectedDocs.map(d => d.path), ["docs/guide.md", "docs/spec.md"]);
  assert.deepEqual(review.files.map(f => [f.path, f.change]), [["src/app.ts", "modified"]]);
  const text = reviewText(req, "zh", review);
  assert.match(text, /疑似过期文档 · 2 篇/);
  assert.match(text, /断链体检 · 1 处/);
  assert.doesNotMatch(text, /EditMode/);
});

function scan(workspace, path = "", domain = undefined) {
  const raw = JSON.parse(execFileSync("src-tauri/target/debug/examples/runtime_tool_bridge", [], {
    input: JSON.stringify({ cmd: "canvas_code_structure", workspace, args: { path, ...(domain ? { domain } : {}) } }),
    encoding: "utf8",
    maxBuffer: 8 << 20,
  }));
  assert.equal(raw.ok, true, raw.error);
  return raw.body;
}

test("native bridge scans Markdown temp workspace and MAIN docs/", {
  skip: process.env.MAIN_NATIVE_TOOL_BRIDGE_TEST !== "1",
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "main-md-map-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "docs"), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "docs/index.md"), "# Index\nSee [[notes]] and [code](../src/main.ts#L1).\n");
  await writeFile(join(root, "docs/notes.md"), "# Notes\n");
  await writeFile(join(root, "src/main.ts"), "export const ok = true;\n");
  const data = scan(root, "docs", "markdown");
  assert.equal(data.domain, "markdown");
  assert.ok(data.files.some(f => f.path === "src/main.ts"));
  assert.equal(data.brokenLinks?.length ?? 0, 0);

  const repoDocs = scan(process.cwd(), "docs", "markdown");
  assert.equal(repoDocs.domain, "markdown");
  assert.ok(repoDocs.types.filter(node => node.kind === "doc").length >= 10);
  assert.ok(repoDocs.links.length >= 10);

  const impact = JSON.parse(execFileSync("src-tauri/target/debug/examples/runtime_tool_bridge", [], {
    input: JSON.stringify({ cmd: "canvas_dependency_graph", workspace: root, args: { path: "docs/notes.md" } }),
    encoding: "utf8",
    maxBuffer: 8 << 20,
  }));
  assert.equal(impact.ok, true, impact.error);
  assert.equal(impact.body.kind, "markdown");
  assert.ok(impact.body.links.some(([a, b]) => impact.body.paths[a] === "docs/index.md" && impact.body.paths[b] === "docs/notes.md"));
});
