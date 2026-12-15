import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { readCanvasAnswer, pinCanvasAnswer, pinnedAnswerIds, canvasAnswerMarkdown } = load("src/lib/canvasAnswer.ts");
const { addCanvasEdge, createCanvasBoard, updateCanvasNode, removeCanvasNodes, duplicateCanvasNode,
  canConnectCanvasNodes, normalizeCanvasBoard } = load("src/lib/canvasBoard.ts");
const { collectUpstreamContext, planDownstreamExecution } = load("src/lib/canvasGraph.ts");

const spec = {
  view: "compute", title: "Review budget",
  nodes: [
    { id: "v", kind: "parameter", title: "Files", min: 1, max: 100, step: 1, value: 12 },
    { id: "t", kind: "constant", title: "Minutes per file", value: 8, unit: "min" },
    { id: "d", kind: "calculate", title: "Total time", op: "multiply", unit: "min", left: "v", right: "t" },
    { id: "ok", kind: "check", title: "Within budget", op: "lte", threshold: 120, unit: "min", input: "d" },
    { id: "result", kind: "display", title: "Result", input: "ok" },
  ],
};
const source = { sessionKey: "s", turnId: "t", messageId: "m" };
const compute = () => load("src/lib/canvasCompute.ts");

test("MAIN can present and pin a live calculation, restoring only authored inputs and typed wires", () => {
  const answer = readCanvasAnswer(spec, "block");
  assert.equal(answer?.view, "compute");
  const { evaluateCanvas } = compute();
  const preview = answer.graph;
  const results = evaluateCanvas(preview);
  assert.equal(results.get("d").value, 96);
  assert.equal(results.get("result").value, true);
  const edited = updateCanvasNode(preview, "v", { value: 18 });
  const changed = evaluateCanvas(edited, results);
  assert.equal(changed.get("result").value, false);
  assert.equal(changed.get("t"), results.get("t"), "unchanged branches are reused");
  assert.equal(results.get("result").value, true);
  const board = pinCanvasAnswer(createCanvasBoard(), source, { ...answer, graph: edited });
  const ids = pinnedAnswerIds(board, source, answer.id);
  assert.equal(ids.length, 5);
  assert.ok(ids.every(id => !spec.nodes.some(node => node.id === id)));
  assert.ok(board.edges.every(edge => edge.targetHandle && ids.includes(edge.source) && ids.includes(edge.target)));
  assert.equal(pinCanvasAnswer(board, source, answer), board);
  const restored = normalizeCanvasBoard(JSON.parse(JSON.stringify(board)));
  assert.equal(evaluateCanvas(restored).get(ids[4]).value, false);
  const copy = duplicateCanvasNode(restored, ids[3]);
  assert.equal(copy.board.nodes.at(-1).source, undefined);
  assert.equal(evaluateCanvas(copy.board).get(copy.duplicatedId).error, "missing");
});

test("a reply only presents controls connected to a result, never a duplicate threshold", () => {
  const standalone = { id: "limit", kind: "constant", title: "Budget", value: 120, unit: "min" };
  const unused = { ...spec.nodes[0], id: "orphan" };
  const answer = readCanvasAnswer({ ...spec, nodes: [standalone, ...spec.nodes, unused] }, "block");
  assert.deepEqual(answer.graph.nodes.map(n => n.id), spec.nodes.map(n => n.id));
  assert.equal(readCanvasAnswer({ ...spec, nodes: [standalone, unused, { ...spec.nodes[3], input: "limit" }] }, "block"), null);
});

const { readImpact, reviewTemplate, expandedRouteIds, importLabel } = load("src/lib/canvasExperiments.ts");
const { analyzeImpact, importChain, impactText, isImpactPath } = load("src/lib/canvasImpact.ts");
const entry = "src/core/board.ts";
const request = { view: "impact", title: "Change impact", path: entry, depth: 2 };
const snapshot = {
  kind: "modules", root: 0, capturedAt: 1735603200000, unresolved: 2, skipped: 1, truncated: true,
  paths: [entry, "src/consumer.ts", "src/types.ts", "src/ui.tsx", "src/app.ts", "src/core/ports.ts", "src/unrelated.ts"],
  links: [[1,0,3,false],[2,0,9,true],[3,1,8,false],[3,2,1,false],[4,3,5,false],[0,5,7,false],[5,0,1,true]],
};
const query = { ...request, direction: "dependents", includeTypes: true, snapshot };

test("import filtering deduplicates paths, counts short routes, and explains type-only cycles", () => {
  const { rows, direct, cycle } = analyzeImpact(query);
  assert.equal(rows.length, 4);
  assert.equal(direct, 3);
  const ui = rows.find(r => r.id === 3);
  assert.equal(ui.depth, 2);
  assert.deepEqual(importChain(ui, "dependents").map(s => [s.path, s.line]),
    [["src/ui.tsx",8], ["src/consumer.ts",3], [entry,0]]);
  assert.deepEqual(importChain(cycle, "dependents").map(s => [s.path,s.line,s.typeOnly]),
    [[entry,7,false], ["src/core/ports.ts",1,true], [entry,0,false]]);
  const withoutTypes = analyzeImpact({ ...query, includeTypes: false });
  assert.equal(withoutTypes.cycle, undefined);
  assert.deepEqual(withoutTypes.rows.map(r => r.id), [1,3]);
  assert.equal(analyzeImpact({ ...query, depth: 1 }).rows.length, 3);
  assert.equal(analyzeImpact({ ...query, depth: 0 }).rows.length, 5);
  const opposite = analyzeImpact({ ...query, direction: "dependencies" });
  assert.deepEqual(importChain(opposite.rows[0], "dependencies").map(s => [s.path,s.line]), [[entry,7],["src/core/ports.ts",0]]);
  const text = impactText({ ...query, focusPath: "src/ui.tsx" }, { rows, direct, cycle }, "en");
  assert.match(text, /Selected · src\/ui.tsx:8 → src\/consumer.ts:3/);
  assert.match(text, /Partial scan.*1 incomplete.*2 unresolved/);
  assert.match(text, /Cycle · .*ports.ts:1 \(type\)/);
  assert.doesNotMatch(text, /unrelated/);
});

test("re-expanding paths and cycles finds intact illustrations across languages and never follows data edges", () => {
  const { rows, cycle } = analyzeImpact(query);
  for (const row of [rows.find(item => item.id === 3), cycle]) {
    const route = importChain(row, "dependents");
    const steps = row === cycle ? route.slice(0, -1) : route;
    const nodes = steps.map(({ path, line }, i) => ({ kind: "file", id: "n" + i, path, referenceLine: line || undefined }));
    const visualEdges = route.slice(0, -1).map((step, i) => ({
      id: "e" + i, source: nodes[i].id, target: nodes[(i + 1) % nodes.length].id, label: importLabel(step, "zh"),
    }));
    const board = { ...createCanvasBoard(), nodes, visualEdges };
    assert.deepEqual(expandedRouteIds(board, route), nodes.map(n => n.id));
    assert.equal(expandedRouteIds({ ...board, visualEdges: [], edges: visualEdges }, route), undefined);
    assert.equal(expandedRouteIds({ ...board, visualEdges: visualEdges.slice(0, -1) }, route), undefined);
    assert.equal(expandedRouteIds(board, [{ ...route[0], typeOnly: !route[0].typeOnly }, ...route.slice(1)]), undefined);
    assert.equal(expandedRouteIds(board, [{ ...route[0], line: 99 }, ...route.slice(1)]), undefined);
  }
});

test("a local scan feeds arithmetic, survives filtering and pinning, and never comes from a model", () => {
  const answer = readCanvasAnswer({ ...request, review: { minutesPerFile: 8, budgetMinutes: 24 } }, "impact", "en");
  assert.equal(answer.view, "impact");
  const { evaluateCanvas, solveCondition } = compute();
  const original = answer.graph;
  assert.equal(evaluateCanvas(original).get("budget").error, "pending");
  const scanned = updateCanvasNode(original, "count", {snapshot});
  const frames = evaluateCanvas(scanned);
  assert.equal(frames.get("cost").value, 32);
  assert.equal(frames.get("budget").value, false);
  assert.equal(solveCondition(frames.get("budget"), scanned.nodes[1], "max"), 6);
  const quote = canvasAnswerMarkdown({ ...answer, graph:scanned }, undefined, "en");
  assert.match(quote, /32 min/);
  const changed = updateCanvasNode(scanned, "count", {includeTypes:false});
  assert.equal(evaluateCanvas(changed).get("budget").value, true);
  assert.equal(evaluateCanvas(changed).get("cost").value, 16);
  assert.equal(original.nodes[0].snapshot, undefined);
  const pinned = pinCanvasAnswer(createCanvasBoard(), source, { ...answer, graph: changed });
  const reloaded = normalizeCanvasBoard(JSON.parse(JSON.stringify(pinned)));
  assert.equal(reloaded.schemaVersion, 3);
  assert.equal(reloaded.nodes[0].includeTypes, false);
  assert.equal(evaluateCanvas(reloaded).get(reloaded.nodes[2].id).value, 16);
  assert.equal(quote.includes("16 min"), false);
  assert.equal(readImpact({ ...request, snapshot }, "zh"), null);
  assert.equal(readCanvasAnswer({ ...request, workspace: "/host" }, "r"), null);
  assert.ok(readImpact({ ...request, path:"Assets/Scripts/Editor.cs" }, "zh"));
});

test("host IDs, code, hidden paths, invalid ports, cycles and unbounded controls are rejected", () => {
  for (const path of ["/etc/files.ts","x.ts\n","src/../escape.ts","src//file.ts",".hidden/secret.ts","a\\b.ts",
    "file:///tmp/a.js", "A.cs", "other/config.json", "C:/bad.ts", 42, "字".repeat(200)+".ts"]) {
    assert.equal(isImpactPath(path), false, String(path));
    assert.equal(readCanvasAnswer({ ...request, path }, "block"), null);
  }
  for (const patch of [{ direction:"write" },{depth:-1},{depth:1.5},{focusPath:"x"},{includeTypes:1},
    { review:{minutesPerFile:2} }, { review:{minutesPerFile:2,budgetMinutes:3,command:"x"} }]) {
    assert.equal(readCanvasAnswer({ ...request, ...patch }, "block"), null);
  }
  for (const [index, patch] of [[0,{id:"t"}],[0,{min:-1e99}],[0,{step:0.000001}],[0,{step:2,value:4}],
    [0,{source}],[0,{kind:"tool"}],[0,{script:"code"}],[1,{unit:"m\ns"}],[2,{op:"eval"}],[2,{right:"missing"}],
    [2,{right:"d"}],[2,{right:"ok"}],[3,{input:"result"}],[4,{input:"result"}]]) {
    const candidate = structuredClone(spec);
    Object.assign(candidate.nodes[index],patch);
    assert.equal(readCanvasAnswer(candidate,"block"),null,JSON.stringify(patch));
  }
  assert.equal(readCanvasAnswer({ ...spec, edges:[] }, "block"), null);
  assert.equal(readCanvasAnswer({ ...spec, nodes:Array(25).fill(spec.nodes[0]) }, "block"), null);
});

test("a typed socket has one producer, operands may share a source, and invalid results propagate", () => {
  const { evaluateCanvas, formatResult } = compute();
  const board = readCanvasAnswer(spec, "block").graph;
  assert.equal(canConnectCanvasNodes(board, "t", "d", "left"), false);
  const disconnected = removeCanvasNodes(board, ["t"]);
  assert.equal(evaluateCanvas(disconnected).get("result").error, "missing");
  assert.equal(canConnectCanvasNodes(disconnected, "v", "d", "left"), false);
  assert.equal(canConnectCanvasNodes(disconnected, "ok", "d", "right"), false);
  assert.equal(canConnectCanvasNodes(disconnected, "v", "d", "right"), true);
  const square = addCanvasEdge(disconnected, "v", "d", "right");
  assert.equal(evaluateCanvas(square).get("d").value, 144);
  const division = updateCanvasNode(updateCanvasNode(board, "t", { value:0 }),"d",{op:"divide"});
  const zero = evaluateCanvas(division);
  assert.equal(zero.get("result").value, null);
  assert.equal(formatResult(zero.get("result"), "zh"), "除数不能为零");
  const invalid = updateCanvasNode(updateCanvasNode(board, "v",{unit:"s"}), "d",{op:"add"});
  assert.equal(evaluateCanvas(invalid).get("d").error, "units");
  const withVisuals = { ...board, visualEdges:[{id:"cycle",source:"ok",target:"v"}] };
  assert.equal(evaluateCanvas(withVisuals).get("result").value,true);
  assert.equal(evaluateCanvas({ ...board, edges:[...board.edges,{source:"ok",target:"d",targetHandle:"left"}] }).get("result").error,"cycle");
});

test("the solver respects non-monotone formulas, discrete bounds, fractions and impossible conditions", () => {
  const { evaluateCanvas, solveCondition, rangeValue, validRange, snapValue } = compute();
  const square = readCanvasAnswer({ ...spec, nodes: [
    { ...spec.nodes[0], id:"x", min:-2, max:2, step:0.1, value:0 },
    { ...spec.nodes[2], left:"x", right:"x" },
    { ...spec.nodes[3], threshold:0.09, op:"eq" },
  ] }, "square").graph;
  const input = square.nodes[0];
  const target = evaluateCanvas(square).get("ok");
  assert.equal(solveCondition(target, input), -0.3);
  assert.equal(solveCondition(target, input, "max"), 0.3);
  assert.equal(solveCondition(evaluateCanvas(updateCanvasNode(square, "ok", { threshold: -5 })).get("ok"), input), null);
  assert.equal(rangeValue(input, 10), -1);
  assert.equal(snapValue(input, 100), 2);
  assert.equal(snapValue(input, -100), -2);
  assert.equal(validRange({ min:1, max:1, step:1 }), false);
  assert.equal(validRange({ min:0, max:1, step:0.00001 }), false);
  assert.equal(validRange({ min:0, max:1, step:0.0005 }), true);
  assert.equal(input.value, 0, "solving is side effect free until explicitly applied");
});

test("computed outputs provide bounded evidence only to explicit downstream generation", async () => {
  const noIO = async () => { throw new Error("unexpected I/O"); };
  const deps = { readFile:noIO, readCanvasImage:noIO, readCanvasAssetContent:noIO };
  const graph = readImpact({ ...request, review:{ minutesPerFile:8, budgetMinutes:120 } }, "en");
  const scanned = updateCanvasNode(graph, "count", { snapshot });
  const note = { id:"report", kind:"note", title:"Summary", x:0,y:0,markdown:"Report" };
  const board = addCanvasEdge({ ...scanned,nodes:[...scanned.nodes,note] }, "cost", "report");
  const result = await collectUpstreamContext(board, "report", { deps });
  assert.match(result.promptSection, /32 min/);
  assert.doesNotMatch(result.promptSection, /src\/|entry|links|root|unresolved/);
  assert.equal(result.sources.length, 1);
  assert.deepEqual(result.workspaceFiles, []);
  assert.deepEqual(planDownstreamExecution(board, "count"), ["report"]);
  assert.deepEqual(planDownstreamExecution(scanned, "count"), []);
  const missing = await collectUpstreamContext(updateCanvasNode(board,"count",{snapshot:undefined}), "report", { deps });
  assert.equal(missing.unavailable.length, 1);
  assert.equal(missing.promptSection,"");
  const { evaluateCanvas } = compute();
  for (const language of ["zh","en"]) {
    const template = reviewTemplate(language);
    assert.equal(evaluateCanvas(template).get("cost").value, 96);
  }
});

test("local graph operations are named and comparison semantics include rounded equality", () => {
  const { evaluateCanvas } = compute();
  const graph = readCanvasAnswer(spec, "block").graph;
  for (const [op, expected] of Object.entries({add:20, subtract:4, multiply:96, divide:1.5, min:8, max:12})) {
    assert.equal(evaluateCanvas(updateCanvasNode(graph,"d",{op})).get("d").value,expected,op);
  }
  for (const [op, expected] of Object.entries({gte:true, lte:true, gt:false, lt:false, eq:true})) {
    assert.equal(evaluateCanvas(updateCanvasNode(graph,"ok",{op,threshold:96})).get("result").value,expected,op);
  }
  const reverse = readCanvasAnswer({ ...spec, nodes:[...spec.nodes].reverse() }, "block");
  assert.equal(evaluateCanvas(reverse.graph).get("result").value,true);
});

test("large cyclic projects stay bounded and a saved quote contains only a small sample of paths", () => {
  const length = 2500;
  const paths = Array.from({ length }, (_, i) => `src/Module${i}.ts`);
  const links = paths.map((_, i) => [(i+1)%length, i, 1, false]);
  const input = { ...query, path: paths[0], depth:0, snapshot:{...snapshot, paths, links}, focusPath:paths[length-1] };
  const result = analyzeImpact(input);
  assert.equal(result.rows.length,length-1);
  assert.equal(result.cycle.depth,length);
  assert.equal(result.rows[length-2].depth,length-1);
  const quote = impactText(input,result,"zh");
  assert.ok(quote.length < 1900);
  assert.match(quote, /选中 · src\/Module2499/);
  assert.doesNotMatch(quote, /Module82\.ts/);
});

test("native project index → Canvas filters → review budget and quoted evidence", {
  skip: process.env.MAIN_NATIVE_TOOL_BRIDGE_TEST !== "1",
}, async t => {
  const { execFileSync } = await import("node:child_process");
  const { default: fs } = await import("node:fs/promises");
  const { default: path } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = await fs.mkdtemp(path.join(tmpdir(),"main-interactive-"));
  t.after(() => fs.rm(root,{ recursive:true, force:true }));
  const write = async (relative, text) => {
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file),{ recursive:true });
    await fs.writeFile(file, text);
  };
  await write(entry, 'export const revision = 5; export type Board = string;');
  await write("src/Editor.tsx", 'import { revision } from "./core/board";');
  await write("src/tools.ts", 'interface Action { board: import("./core/board").Board }');
  await write("src/app.ts", 'export * from "./Editor";');
  await write("src/.gitignore", "/generated/");
  await write("src/generated/Build.ts", 'export * from "../core/board";');
  const scan = JSON.parse(execFileSync("src-tauri/target/debug/examples/runtime_tool_bridge", [], {
    input: JSON.stringify({ cmd:"canvas_dependency_graph", workspace:root, args:{path:entry} }), encoding:"utf8",
  }));
  assert.equal(scan.ok,true);
  assert.equal(scan.body.paths.length,4);
  const graph = readImpact({ ...request, review:{ minutesPerFile:8,budgetMinutes:20 } }, "en");
  const full = updateCanvasNode(graph,"count",{snapshot:scan.body});
  const filtered = updateCanvasNode(full,"count",{includeTypes:false});
  const { evaluateCanvas, localSnapshot } = compute();
  assert.equal(evaluateCanvas(full).get("budget").value,false);
  const budget = evaluateCanvas(filtered).get("budget");
  assert.equal(budget.value,true);
  const quote = localSnapshot(budget,"en");
  assert.match(quote,/src\/app.ts:1 → src\/Editor.tsx:1 → src\/core\/board.ts/);
  assert.doesNotMatch(quote,/generated|revision = 5|tools\.ts/);
});
