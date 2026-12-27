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
const { analyzeStructure, followCall, isExtra, structureMatches, structureText, withStructure } = load("src/lib/canvasStructure.ts");
const { analyzeReview, reviewText } = load("src/lib/canvasStructureReview.ts");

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
});
