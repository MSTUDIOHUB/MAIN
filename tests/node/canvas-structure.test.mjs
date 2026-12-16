import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { readCanvasAnswer, pinCanvasAnswer, canvasAnswerMarkdown } = load("src/lib/canvasAnswer.ts");
const { parseCanvasDocument } = load("src/lib/canvasAnswerMarkdown.ts");
const { createCanvasBoard, normalizeCanvasBoard, addCanvasEdge, updateCanvasNode } = load("src/lib/canvasBoard.ts");
const { defaultLocalNode, readStructure, structureDiagram, expandedStructureIds, appendExperiment } = load("src/lib/canvasExperiments.ts");
const { analyzeStructure, followCall, structureText, structurePage, structureMatches, withStructure } = load("src/lib/canvasStructure.ts");
const { evaluateCanvas } = load("src/lib/canvasCompute.ts");

const spec = { view: "structure", title: "Project structure" };
const initial = (options = {}) => readStructure({ ...spec, ...options }, "en").nodes[0];
const snapshot = {
  scope: "", capturedAt: 7000, truncated: false, skipped: 0, ambiguous: 0,
  assemblies: [
    { name: "App", path: "Runtime/App.asmdef", references: [1], external: 2 },
    { name: "Base", path: "Runtime/Base/Base.asmdef", references: [], external: 0 },
  ],
  files: ["Runtime/Core/Entry.cs", "Runtime/Core/App.cs", "Runtime/Base/Core/Contracts.cs",
    "Runtime/Audio/Sound.cs", "Editor/Preview.cs", "Tests/Sample.cs"].map((path, i) => ({ path, assembly: i === 2 ? 1 : 0 })),
  types: ["Entry", "App", "IService", "Sound", "Preview", "Sample"].map((name, file) => ({
    file, name, namespace: "Studio", arity: 0, kind: file === 2 ? "interface" : "class", line: file + 1,
    methods: file === 0 ? [["Awake", 5], ["OnDestroy", 18]] : [["Init", 7], ["Stop", 33]],
  })),
  links: [
    [0, 1, "creates", 6, "Awake", ""], [0, 1, "calls", 9, "Awake", "Init"],
    [0, 1, "calls", 19, "OnDestroy", "Stop"], [1, 2, "calls", 12, "Init", "Init"],
    [3, 2, "implements", 4, "", ""], [1, 2, "uses", 13, "Init", ""],
    [4, 2, "implements", 5, "", ""], [5, 2, "implements", 6, "", ""],
  ],
};

test("structure requests are strict, non-executable and never accept an index from Markdown", () => {
  const fence = value => "```present_canvas\n" + JSON.stringify(value) + "\n```";
  const valid = { ...spec, path: "Packages/com.example/Runtime", symbol: "Studio.IService", relation: "contracts" };
  const result = parseCanvasDocument(fence(valid), "en");
  assert.equal(result.blocks[0].graph.schemaVersion, 4);
  assert.equal(initial({ symbol: "IService", relation: "implementations" }).relation, "contracts");
  assert.equal(evaluateCanvas(result.blocks[0].graph).get("structure").error, "pending");
  for (const extra of [
    { path: "../secret" }, { path: "Library/cached.cs" }, { path: "Docs~/template" },
    { path: "src/entry.ts" }, { path: "Assets/Ref.asmref" }, { path: "/repo" }, { path: "C:\\code" }, { path: ".MAIN/cache" }, { path: 1 }, { path: "x//y" },
    { snapshot }, { focus: 2 }, { selected: 0 }, { relation: "run" }, { includeExtras: 1 },
    { symbol: "Thing.Delete(path)" }, { symbol: "A\nB" }, { tool: "read_file" }, { x: 12 }, { workspace: "/repo" },
  ]) {
    const markdown = fence({ ...valid, ...extra });
    assert.equal(parseCanvasDocument(markdown).blocks.length, 0, JSON.stringify(extra));
    assert.equal(parseCanvasDocument(markdown).markdown, markdown);
  }
});

test("the overview separates same-named folders, excludes editor/tests and keeps assembly direction", () => {
  const req = { ...initial(), snapshot };
  const view = analyzeStructure(req);
  assert.equal(view.count, 4);
  assert.equal(view.fileCount, 4);
  assert.equal(view.assemblies.length, 2);
  assert.equal(view.folders.length, 3);
  assert.match(structureText(req, view, "en"), /App → Base/);
  assert.equal(analyzeStructure({ ...req, includeExtras: true }).count, 6);
  assert.equal(analyzeStructure({ ...req, folder: "Runtime/Core" }).count, 2);
  assert.equal(withStructure(initial({ path: "Runtime/Core/Entry.cs" }), snapshot).focus, 0);
  assert.equal(withStructure(initial({ symbol: "Sample" }), snapshot).includeExtras, true);
});

test("method search works without a class name, keeps file and type hits, and merges overloads", () => {
  const data = structuredClone(snapshot);
  data.types[1].methods.push(["Init", 82]);
  const view = analyzeStructure({ ...initial(), snapshot: data });
  const find = query => structureMatches(view, query).map(({ id, method, line }) => [id, method, line]);
  assert.deepEqual(find("AWAKE()"), [[0, "Awake", 5]]);
  assert.deepEqual(find("App.In"), [[1, "Init", 7]]);
  assert.deepEqual(find("Studio.App.Init"), [[1, "Init", 7]]);
  assert.deepEqual(find("App")[0], [1, undefined, 2]);
  assert.deepEqual(find("Core/Contracts.cs"), [[2, undefined, 3]]);
  assert.equal(find("Init").length, 3);
  assert.equal(find("Sample.Init").length, 0);
});

test("typed calls retain line evidence and allow precise Type.Method queries, including qualified symbols", () => {
  const req = { ...initial(), ...withStructure(initial({ symbol: "Studio.Entry.Awake()" }), snapshot) };
  assert.equal(req.focus, 0);
  assert.equal(req.method, "Awake");
  assert.equal(req.relation, "calls");
  const view = analyzeStructure(req);
  assert.equal(view.count, 1);
  assert.deepEqual(view.peers[0].evidence, [1, 0]);
  assert.deepEqual(structurePage(view, 0).map(side => side.length), [0, 1]);
  const diagram = structureDiagram(view, 0, 1, "en");
  assert.deepEqual(diagram.nodes.map(n => [n.title, n.referenceLine]), [["Entry.Awake()", 9], ["App.Init()", 7]]);
  assert.match(structureText(req, view, "en"), /Entry.Awake → App.Init · calls · Runtime\/Core\/Entry.cs:9/);
  assert.doesNotMatch(structureText(req, view, "en"), /OnDestroy|Stop/);
  const next = analyzeStructure({ ...req, focus: 1, method: "Init" });
  assert.deepEqual(next.peers.map(p => p.id), [2, 0]);
  const incoming = structureDiagram(next, 0, 1, "en");
  assert.deepEqual(incoming.nodes.map(n => [n.title, n.referenceLine]), [
    ["App.Init()", 7], ["Entry.Awake()", 9], ["IService.Init()", 7],
  ]);
  const unresolved = withStructure(initial({ symbol: "Missing" }), snapshot);
  assert.equal(unresolved.focus, undefined);
  assert.equal(unresolved.symbol, "Missing");
});

test("following a call preserves the evidence into a contracts view and unfolds the entire path", () => {
  const start = { ...initial({ relation: "calls" }), focus: 0, snapshot };
  const app = { ...start, ...followCall(analyzeStructure(start), 1) };
  const service = { ...app, ...followCall(analyzeStructure(app), 3) };
  assert.deepEqual(service.trail, [1, 3]);
  assert.equal(service.method, "Init");
  const back = followCall(analyzeStructure(service), 3);
  assert.equal(back.focus, 1);
  assert.deepEqual(back.trail, [1]);
  const req = { ...service, relation: "contracts", method: undefined };
  const view = analyzeStructure(req);
  const text = structureText(req, view, "en");
  assert.match(text, /Entry.Awake → App.Init.*Entry.cs:9\nApp.Init → IService.Init.*App.cs:12\nSound → IService/);
  const group = structureDiagram(view, 0, undefined, "en");
  assert.deepEqual(group.nodes.map(n => n.title), ["IService", "Sound", "App.Init()", "Entry.Awake()"]);
  assert.deepEqual(group.nodes.map(n => n.referenceLine), [3, 4, 12, 9]);
  assert.deepEqual(group.visualEdges.map(e => e.label), ["implements · L4", "calls · L12", "calls · L9"]);
  assert.deepEqual(group.edges, []);
  assert.deepEqual(expandedStructureIds(group, structureDiagram(view, 0, undefined, "en")), group.nodes.map(n => n.id));
  assert.equal(withStructure(req, snapshot).trail, undefined);
});

test("a rescan preserves the declaration identity, clears stale evidence and refuses ambiguous short names", () => {
  const req = { ...initial(), snapshot, focus: 2, selected: 4 };
  const other = { ...snapshot, types: [{ ...snapshot.types[2], file: 4, namespace: "Other" }, ...snapshot.types] };
  assert.equal(withStructure(initial({ symbol: "IService" }), other).focus, undefined);
  assert.equal(withStructure(initial({ symbol: "Other.IService" }), other).focus, 0);
  const updated = withStructure(req, other);
  assert.equal(updated.focus, 3);
  assert.equal(updated.selected, undefined);
  assert.equal(withStructure(req, { ...snapshot, types: snapshot.types.filter(t => t.name !== "IService") }).focus, undefined);
  assert.equal(withStructure({ ...req, focus: undefined }, other).focus, undefined);
});

test("the selected type count drives local nodes and survives repeated pinning and mixed v3/v4 edits", () => {
  const answer = readCanvasAnswer({ ...spec, symbol: "IService", relation: "contracts" }, "s", "en");
  Object.assign(answer.graph.nodes[0], withStructure(answer.graph.nodes[0], snapshot));
  assert.match(canvasAnswerMarkdown(answer, undefined, "en"), /Sound → IService · implements/);
  const source = { sessionKey: "local", messageId: "msg" };
  const board = pinCanvasAnswer(createCanvasBoard(), source, answer);
  assert.equal(pinCanvasAnswer(board, source, answer), board);
  const display = defaultLocalNode("display", "en");
  const mixed = appendExperiment(board, { ...createCanvasBoard(), schemaVersion: 3, nodes: [display] }, { x: 1130, y: 0 });
  assert.equal(mixed.schemaVersion, 4);
  const [src, target] = mixed.nodes;
  const wired = addCanvasEdge(mixed, src.id, target.id);
  assert.equal(evaluateCanvas(wired).get(target.id).value, 1);
  const changed = updateCanvasNode(wired, src.id, { includeExtras: true });
  assert.equal(evaluateCanvas(changed).get(target.id).value, 3);
  const restored = normalizeCanvasBoard(JSON.parse(JSON.stringify(changed)));
  assert.equal(restored.schemaVersion, 4);
  assert.equal(evaluateCanvas(restored).get(target.id).value, 3);
  assert.equal(addCanvasEdge(restored, target.id, src.id), restored);
});

test("unfolding uses directional illustration edges, respects selected sites, pages and moved cards", () => {
  const req = { ...initial(), snapshot, focus: 1, relation: "calls", selected: 2 };
  const group = structureDiagram(analyzeStructure(req), 0, req.selected, "en");
  assert.deepEqual(group.nodes.map(n => n.title), ["App", "Entry", "IService"]);
  assert.equal(group.nodes[1].referenceLine, 1);
  assert.equal(group.edges.length, 0);
  assert.equal(group.visualEdges[0].source, group.nodes[1].id);
  assert.equal(group.visualEdges[0].label, "calls · L19");
  assert.equal(group.visualEdges[1].source, group.nodes[0].id);
  group.nodes[1].x = 100;
  const second = structureDiagram(analyzeStructure(req), 0, req.selected, "en");
  assert.deepEqual(expandedStructureIds(group, second), group.nodes.map(n => n.id));
  assert.equal(expandedStructureIds({ ...group, visualEdges: [] }, second), undefined);
  const large = { ...snapshot, types: [...snapshot.types], links: [...snapshot.links] };
  for (let i = 0; i < 12; i++) {
    const id = large.types.push({ ...snapshot.types[3], name: "Impl" + i }) - 1;
    large.links.push([id, 2, "implements", i + 15, "", ""]);
  }
  const view = analyzeStructure({ ...req, snapshot: large, focus: 2, relation: "contracts" });
  assert.deepEqual(structurePage(view, 0).map(side => side.length), [5, 5]);
  assert.equal(structurePage(view, 1).flat().length, 3);
  assert.equal(new Set([0, 1].flatMap(i => structurePage(view, i).flat().map(p => p.id))).size, 13);
});

function scan(workspace, path = "") {
  const raw = JSON.parse(execFileSync("src-tauri/target/debug/examples/runtime_tool_bridge", [], {
    input: JSON.stringify({ cmd: "canvas_code_structure", workspace, args: { path } }), encoding: "utf8", maxBuffer: 4 << 20,
  }));
  assert.equal(raw.ok, true, raw.error);
  return raw.body;
}

test("real native scan → method query → editable file illustration", {
  skip: process.env.MAIN_NATIVE_TOOL_BRIDGE_TEST !== "1",
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "main-structure-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "Core.asmdef"), '{"name":"Core"}');
  await writeFile(join(root, "Services.cs"), "namespace Game; public interface IService { void Init(); }\nclass Audio : IService { public void Init() {} }");
  await writeFile(join(root, "App.cs"), "namespace Game; class App { public void Run(IService s) {\n s.Init();\n} }");
  const data = scan(root);
  assert.equal(data.files.every(f => f.assembly === 0), true);
  const req = initial({ symbol: "Game.App.Run" });
  const view = analyzeStructure({ ...req, ...withStructure(req, data) });
  const group = structureDiagram(view, 0, undefined, "en");
  assert.equal(group.nodes[1].path, "Services.cs");
  assert.equal(group.visualEdges[0].label, "calls · L2");
});

// Opt-in against an actual Unity project or the embedded UPM package checkout.
test("MFramework package → runtime modules, an interface and two initialization calls", {
  skip: !process.env.MAIN_MFRAMEWORK_ROOT,
}, () => {
  const data = scan(process.env.MAIN_MFRAMEWORK_ROOT);
  const request = initial({ symbol: "MFrameworkApp.Initialize", review: true });
  const node = { ...request, ...withStructure(request, data) };
  const { review } = analyzeStructure(node);
  assert.match(data.revision, /^[a-f0-9]{64}$/);
  assert.ok(review.sites.some(s => s.from === "MGameEntry.Awake" && s.incoming));
  assert.ok(review.sites.some(s => s.to === "IMFrameworkModule.Shutdown" && !s.incoming));
  assert.deepEqual(review.related.map(r => r.test.method), [
    "InitializeAndShutdownFollowRegistrationOrder", "SameInstanceRegisteredUnderTwoKeysInitializesOnce",
    "InitializationFailureRollsBackEarlierModules",
  ]);
  assert.ok(review.related.every(r => r.test.result === "pending"));
  assert.equal(review.failures, null);
  const runtime = analyzeStructure({ ...initial(), snapshot: data });
  const byName = name => data.assemblies.find(a => a.name === "MStudio.MFramework." + name);
  assert.ok(byName("Runtime").references.includes(data.assemblies.indexOf(byName("Foundation"))));
  assert.ok(runtime.count < analyzeStructure({ ...initial(), snapshot: data, includeExtras: true }).count);
  const focus = (symbol, relation) => {
    const request = initial({ symbol, relation });
    return analyzeStructure({ ...request, ...withStructure(request, data) });
  };
  assert.ok(structureMatches(runtime, "Awake").some(hit => data.types[hit.id].name === "MGameEntry" && hit.method === "Awake"));
  const implementations = focus("IMFrameworkModule", "contracts").peers.map(p => data.types[p.id].name);
  for (const type of ["MEventBus", "MSceneFlow", "MConfig", "MAudio", "MUIService"]) assert.ok(implementations.includes(type));
  for (const [symbol, target] of [["MGameEntry.Awake", "MFrameworkApp"], ["MFrameworkApp.Initialize", "IMFrameworkModule"]]) {
    const view = focus(symbol, "calls");
    assert.ok(view.peers.some(p => data.types[p.id].name === target && p.evidence.some(i => data.links[i][5] === "Initialize")));
  }
});
