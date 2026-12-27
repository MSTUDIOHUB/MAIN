import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { parseCanvasDocument } = load("src/lib/canvasAnswerMarkdown.ts");
const { readStructure, structureDiagram } = load("src/lib/canvasExperiments.ts");
const { analyzeStructure, followCall, inferStructureSliceRange, isExtra, structureMatches, structureText, withStructure } = load("src/lib/canvasStructure.ts");
const { analyzeReview, godotTestCommand, isRunnableGodotEditor, reviewText } = load("src/lib/canvasStructureReview.ts");

const godotSnapshot = {
  domain: "gdscript",
  scope: "",
  editor: "Godot 4.3",
  capturedAt: 1000,
  revision: "a".repeat(64),
  assemblies: [],
  files: [
    { path: "scripts/game_bus.gd", assembly: null, digest: "1".repeat(64) },
    { path: "scripts/player.gd", assembly: null, digest: "2".repeat(64) },
    { path: "scenes/player.tscn", assembly: null, digest: "3".repeat(64) },
    { path: "addons/plugin/helper.gd", assembly: null, digest: "4".repeat(64) },
    { path: "tests/test_player.gd", assembly: null, digest: "5".repeat(64) },
  ],
  types: [
    { file: 0, name: "GameBus", namespace: "scripts", arity: 0, kind: "autoload", line: 1, methods: [["emit_score", 3]], methodHashes: ["h1"] },
    { file: 1, name: "Player", namespace: "scripts", arity: 0, kind: "class", line: 1, methods: [["score", 4]], methodHashes: ["h2"] },
    { file: 2, name: "player", namespace: "scenes", arity: 0, kind: "scene", line: 1, methods: [], methodHashes: [] },
    { file: 3, name: "PluginHelper", namespace: "addons/plugin", arity: 0, kind: "script", line: 1, methods: [], methodHashes: [] },
    { file: 4, name: "test_player", namespace: "tests", arity: 0, kind: "script", line: 1, methods: [["test_score", 3]], methodHashes: ["t1"], tests: [[0, null]] },
  ],
  links: [
    [1, 0, "calls", 5, "score", "emit_score"],
    [2, 1, "uses", 2, "", ""],
    [4, 1, "calls", 4, "test_score", "score"],
  ],
  skipped: 0,
  ambiguous: 0,
  truncated: false,
};

test("readStructure accepts GDScript domain, .gd/.tscn/project.godot paths and rejects mismatches", () => {
  const fence = value => "```present_canvas\n" + JSON.stringify(value) + "\n```";
  const parsed = parseCanvasDocument(fence({ view: "structure", title: "Godot", domain: "gdscript", path: "scripts/player.gd" }), "zh");
  assert.equal(parsed.blocks.length, 1);
  assert.equal(parsed.blocks[0].graph.nodes[0].domain, "gdscript");
  assert.equal(parsed.blocks[0].graph.nodes[0].title, "GDScript 结构");

  const pg = readStructure({ view: "structure", title: "Godot", path: "Games/Demo/project.godot" }, "en").nodes[0];
  assert.equal(pg.title, "GDScript structure");
  assert.equal(isExtra("addons/gut/gut.gd"), true);
  assert.equal(isExtra("scripts/test_player.gd"), true);
  assert.equal(isExtra("scripts/player_test.gd"), true);
  assert.equal(isExtra("scripts/player.gd"), false);

  for (const bad of [
    { domain: "gdscript", path: "Assets/Game.cs" },
    { domain: "gdscript", path: "src/app.ts" },
    { domain: "csharp", path: "scripts/player.gd" },
    { domain: "markdown", path: "scenes/player.tscn" },
  ]) {
    assert.equal(parseCanvasDocument(fence({ view: "structure", title: "Bad", ...bad }), "en").blocks.length, 0, JSON.stringify(bad));
  }
});

test("GDScript map tracks autoloads, scenes, addons filtering, tests and trail", () => {
  const req = { ...readStructure({ view: "structure", title: "Godot", domain: "gdscript", path: "" }, "zh").nodes[0] };
  const overview = analyzeStructure({ ...req, snapshot: godotSnapshot });
  assert.equal(overview.gdscript, true);
  assert.equal(overview.scriptCount, 2);
  assert.equal(overview.sceneCount, 1);
  assert.deepEqual(overview.autoloadIds, [0]);
  assert.match(structureText({ ...req, snapshot: godotSnapshot }, overview, "zh"), /2 个脚本 · 1 个场景 · 1 个 Autoload/);
  assert.match(structureText({ ...req, snapshot: godotSnapshot }, overview, "zh"), /Autoload: GameBus/);

  const withExtras = analyzeStructure({ ...req, snapshot: godotSnapshot, includeExtras: true });
  assert.equal(withExtras.scriptCount, 4);

  const focusedReq = { ...req, ...withStructure({ ...req, path: "scripts/player.gd" }, godotSnapshot), relation: "calls" };
  assert.equal(focusedReq.focus, 1);
  const view = analyzeStructure(focusedReq);
  const next = followCall(view, 0);
  assert.equal(next.focus, 0);
  assert.equal(next.method, "emit_score");
  const diagram = structureDiagram(analyzeStructure({ ...focusedReq, ...next }), 0, undefined, "en");
  assert.deepEqual(diagram.nodes.map(n => n.title), ["GameBus.emit_score()", "Player.score()"]);

  const reviewReq = { ...focusedReq, review: true };
  const review = analyzeReview(reviewReq);
  assert.equal(review.related.length, 1);
  assert.equal(review.related[0].test.name, "tests/test_player.gd::test_score");
  assert.equal(review.related[0].test.eligible, false);
  assert.match(reviewText(reviewReq, "zh", review), /GDScript 变更与测试/);
  assert.equal(structureMatches(overview, "GameBus")[0].id, 0);
});

test("native bridge scans a Godot 4 project fixture", {
  skip: process.env.MAIN_NATIVE_TOOL_BRIDGE_TEST !== "1",
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "main-godot-map-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"), { recursive: true });
  await mkdir(join(root, "scenes"), { recursive: true });
  await writeFile(join(root, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.4")\n[autoload]\nEvents="*res://scripts/events.gd"\n');
  await writeFile(join(root, "scripts/events.gd"), "extends Node\nfunc notify() -> void:\n\tpass\n");
  await writeFile(join(root, "scripts/hero.gd"), "class_name Hero\nextends Node2D\nfunc jump() -> void:\n\tEvents.notify()\n");
  await writeFile(join(root, "scenes/hero.tscn"), '[gd_scene format=3]\n[ext_resource type="Script" path="res://scripts/hero.gd" id="1"]\n');

  const raw = JSON.parse(execFileSync("src-tauri/target/debug/examples/runtime_tool_bridge", [], {
    input: JSON.stringify({ cmd: "canvas_code_structure", workspace: root, args: { path: "" } }),
    encoding: "utf8",
    maxBuffer: 8 << 20,
  }));
  assert.equal(raw.ok, true, raw.error);
  const data = raw.body;
  assert.equal(data.domain, "gdscript");
  assert.equal(data.editor, "Godot 4.4");
  assert.ok(data.types.some(n => n.name === "Events" && n.kind === "autoload"));
  assert.ok(data.types.some(n => n.name === "Hero" && n.kind === "class"));
  assert.ok(data.types.some(n => n.name === "hero" && n.kind === "scene"));

  // Impact graph through native bridge for Godot scene -> script.
  const impact = JSON.parse(execFileSync("src-tauri/target/debug/examples/runtime_tool_bridge", [], {
    input: JSON.stringify({ cmd: "canvas_dependency_graph", workspace: root, args: { path: "scripts/hero.gd" } }),
    encoding: "utf8",
    maxBuffer: 8 << 20,
  }));
  assert.equal(impact.ok, true, impact.error);
  assert.equal(impact.body.kind, "gdscript");
  assert.ok(impact.body.links.some(([a, b]) => impact.body.paths[a] === "scenes/hero.tscn" && impact.body.paths[b] === "scripts/hero.gd"));
});

test("GUT addon detection enables runnable Godot tests, canonical command, and slice range inference", async t => {
  assert.equal(isRunnableGodotEditor("GUT · Godot 4.4"), true);
  assert.equal(isRunnableGodotEditor("GdUnit4 · Godot 4.3"), true);
  assert.equal(isRunnableGodotEditor("Godot 4.4"), false);
  assert.equal(
    godotTestCommand("GUT · Godot 4.4", "", ["tests/test_b.gd::test_two", "tests/test_a.gd::test_one"]),
    "godot --headless --path . -s addons/gut/gut_cmdln.gd -gselect=tests/test_a.gd,tests/test_b.gd -gunit_test_name=test_one|test_two -gexit",
  );
  assert.equal(
    godotTestCommand("GdUnit4 · Godot 4.3", "game", ["game/tests/test_player.gd::test_jump"]),
    "godot --headless --path game -s addons/gdUnit4/runtest.gd --continue -a res://tests/test_player.gd",
  );

  // Slice range inference for GDScript, Markdown, and brace-delimited TS.
  const gdCode = "class_name Player\nextends Node\nfunc jump() -> void:\n\tif true:\n\t\tpass\n\nfunc dash() -> void:\n\tpass\n";
  const gdSlice = inferStructureSliceRange({
    domain: "gdscript", scope: "", capturedAt: 1, assemblies: [], skipped: 0, ambiguous: 0, truncated: false,
    files: [{ path: "player.gd", assembly: null }],
    types: [{ file: 0, name: "Player", namespace: "", arity: 0, kind: "class", line: 1, methods: [["jump", 3], ["dash", 7]] }],
    links: [],
  }, 0, "jump", gdCode);
  assert.deepEqual(gdSlice, { startLine: 3, endLine: 5, symbol: "Player.jump" });

  const mdText = "# Top\nintro\n## Section A\nline1\n```\n## Not a heading\n```\nline2\n## Section B\nend\n";
  const mdSlice = inferStructureSliceRange({
    domain: "markdown", scope: "", capturedAt: 1, assemblies: [], skipped: 0, ambiguous: 0, truncated: false,
    files: [{ path: "doc.md", assembly: null }],
    types: [{ file: 0, name: "Top", namespace: "", arity: 0, kind: "doc", line: 1, methods: [["Section A", 3], ["Section B", 9]] }],
    links: [],
  }, 0, "Section A", mdText);
  assert.deepEqual(mdSlice, { startLine: 3, endLine: 8, symbol: "Top · Section A" });

  const tsText = "export function foo() {\n  const x = { a: 1 };\n  return x;\n}\nexport function bar() { return 2; }\n";
  const tsSlice = inferStructureSliceRange({
    domain: "typescript", scope: "", capturedAt: 1, assemblies: [], skipped: 0, ambiguous: 0, truncated: false,
    files: [{ path: "mod.ts", assembly: null }],
    types: [{ file: 0, name: "mod", namespace: "", arity: 0, kind: "module", line: 1, methods: [["foo", 1], ["bar", 5]] }],
    links: [],
  }, 0, "foo", tsText);
  assert.deepEqual(tsSlice, { startLine: 1, endLine: 4, symbol: "mod.foo" });

  if (process.env.MAIN_NATIVE_TOOL_BRIDGE_TEST === "1") {
    const root = await mkdtemp(join(tmpdir(), "main-godot-gut-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "addons/gut"), { recursive: true });
    await mkdir(join(root, "tests"), { recursive: true });
    await writeFile(join(root, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.4")\n');
    await writeFile(join(root, "addons/gut/gut_cmdln.gd"), "extends SceneTree\n");
    await writeFile(join(root, "tests/test_item.gd"), "extends GutTest\nfunc test_ok() -> void:\n\tpass\n");
    const raw = JSON.parse(execFileSync("src-tauri/target/debug/examples/runtime_tool_bridge", [], {
      input: JSON.stringify({ cmd: "canvas_code_structure", workspace: root, args: { path: "" } }),
      encoding: "utf8",
      maxBuffer: 8 << 20,
    }));
    assert.equal(raw.ok, true, raw.error);
    assert.equal(raw.body.editor, "GUT · Godot 4.4");
    const testType = raw.body.types.find(n => n.name === "test_item");
    assert.deepEqual(testType.tests, [[0, 1]]);
  }
});
