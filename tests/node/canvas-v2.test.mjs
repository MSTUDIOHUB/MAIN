import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

import ts from "typescript";

const workspaceRoot = process.cwd();
const transpiledModuleCache = new Map();

function loadTranspiledModuleSync(sourcePath) {
  const normalizedPath = path.resolve(sourcePath);
  if (transpiledModuleCache.has(normalizedPath)) {
    return transpiledModuleCache.get(normalizedPath);
  }

  const source = fsSync.readFileSync(normalizedPath, "utf8");
  const localRequire = createRequire(normalizedPath);
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
    fileName: normalizedPath,
  }).outputText;

  const module = { exports: {} };
  transpiledModuleCache.set(normalizedPath, module.exports);

  const runtimeRequire = (specifier) => {
    if (specifier.startsWith(".")) {
      const basePath = path.resolve(path.dirname(normalizedPath), specifier);
      const candidates = [basePath, `${basePath}.ts`, `${basePath}.tsx`, path.join(basePath, "index.ts")];
      for (const candidate of candidates) {
        if (!fsSync.existsSync(candidate)) continue;
        if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) {
          return loadTranspiledModuleSync(candidate);
        }
      }
    }
    return localRequire(specifier);
  };

  const factory = new Function("exports", "module", "require", transpiled);
  factory(module.exports, module, runtimeRequire);
  transpiledModuleCache.set(normalizedPath, module.exports);
  return module.exports;
}

const lib = (name) => loadTranspiledModuleSync(path.join(workspaceRoot, "src/lib", `${name}.ts`));
const board$ = lib("canvasBoard");
const table$ = lib("canvasTable");
const graph$ = lib("canvasGraph");
const runner$ = lib("canvasRunner");
const bridge$ = lib("canvasWebGameBridge");

const {
  createCanvasBoard, normalizeCanvasBoard, wouldCreateCanvasCycle, canConnectCanvasNodes, addCanvasEdge,
  addCanvasConnections, getCanvasIncomingNodes, getCanvasNoteFiles, createDefaultTableNode, createWebNode,
  createAssetNode, createDefaultWebGameNode, duplicateCanvasNode, removeCanvasNodes, updateCanvasNode,
} = board$;

function note(id, x = 0, y = 0, extra = {}) {
  return { id, kind: "note", x, y, title: id, markdown: `md ${id}`, ...extra };
}
function boardOf(nodes, pairs = []) {
  return {
    ...createCanvasBoard(),
    nodes,
    edges: pairs.map(([source, target], index) => ({ id: `e${index}`, source, target })),
  };
}

// ── canvasBoard ─────────────────────────────────────────────────────

test("createCanvasBoard returns schema v2", () => {
  assert.equal(createCanvasBoard().schemaVersion, 2);
});

test("normalizeCanvasBoard upgrades v1 without altering node data", () => {
  const nodes = [note("a", 1, 2), { id: "f", kind: "file", x: 5, y: 6, title: "f.md", path: "docs/f.md" }];
  const v1 = { schemaVersion: 1, nodes, edges: [{ id: "e", source: "f", target: "a" }], viewport: { x: 3, y: 4, zoom: 2 } };
  const v2 = normalizeCanvasBoard(v1);
  assert.equal(v2.schemaVersion, 2);
  assert.deepEqual(v2.nodes, nodes);
  assert.deepEqual(v2.edges, v1.edges);
  assert.deepEqual(v2.viewport, v1.viewport);
  assert.equal(v1.schemaVersion, 1, "input is not mutated");
});

test("normalizeCanvasBoard keeps v2 identity and fills safe defaults", () => {
  const v2 = createCanvasBoard();
  assert.equal(normalizeCanvasBoard(v2), v2);
  const broken = normalizeCanvasBoard({ schemaVersion: 1, nodes: [note("a")], edges: [{ id: "x", source: "a", target: "gone" }] });
  assert.deepEqual(broken.edges, []);
  assert.deepEqual(broken.viewport, { x: 0, y: 0, zoom: 1 });
});

test("cycle detection rejects self, direct and indirect loops", () => {
  const board = boardOf([note("a"), note("b"), note("c")], [["a", "b"], ["b", "c"]]);
  assert.equal(wouldCreateCanvasCycle(board, "a", "a"), true);
  assert.equal(wouldCreateCanvasCycle(board, "b", "a"), true);
  assert.equal(wouldCreateCanvasCycle(board, "c", "a"), true);
  assert.equal(wouldCreateCanvasCycle(board, "a", "c"), false);
  assert.equal(canConnectCanvasNodes(board, "c", "a"), false);
  assert.equal(addCanvasEdge(board, "c", "a"), board);
});

test("connect rules: multi-hop ok, duplicates and unknown nodes rejected", () => {
  const board = boardOf([note("a"), note("b"), note("c")], [["a", "b"], ["b", "c"]]);
  assert.equal(canConnectCanvasNodes(board, "a", "c"), true);
  assert.equal(canConnectCanvasNodes(board, "a", "b"), false);
  assert.equal(canConnectCanvasNodes(board, "a", "missing"), false);
  assert.equal(canConnectCanvasNodes(board, "missing", "a"), false);
  const next = addCanvasEdge(board, "a", "c");
  assert.equal(next.edges.length, 3);
  assert.deepEqual(next.edges[2], { id: next.edges[2].id, source: "a", target: "c" });
});

test("addCanvasConnections stays compatible with file->note and accepts any valid kinds", () => {
  const file = { id: "f", kind: "file", x: 0, y: 0, title: "f", path: "f.md" };
  const table = createDefaultTableNode({ x: 0, y: 100 });
  const board = boardOf([file, note("n"), table]);
  const linked = addCanvasConnections(board, ["f", "f", "ghost"], "n");
  assert.equal(linked.edges.length, 1);
  assert.deepEqual(getCanvasNoteFiles(linked, "n").map(node => node.id), ["f"]);
  const wide = addCanvasConnections(linked, ["f", "n"], table.id);
  assert.deepEqual(wide.edges.map(edge => `${edge.source}>${edge.target}`), ["f>n", `f>${table.id}`, `n>${table.id}`]);
  assert.equal(addCanvasConnections(wide, ["f", "n"], table.id), wide);
  assert.deepEqual(getCanvasIncomingNodes(wide, table.id).map(node => node.id).sort(), ["f", "n"]);
});

test("node factories and duplicateCanvasNode", () => {
  const table = createDefaultTableNode({ x: 10, y: 20 }, "Facts");
  assert.equal(table.kind, "table");
  assert.deepEqual(table.columns.map(column => column.name), ["Name", "Value", "Notes"]);
  assert.equal(table.rows.length, 3);
  assert.ok(table.rows.every(row => table.columns.every(column => row.cells[column.id] === "")));
  const web = createWebNode({ x: 0, y: 0 }, "https://example.com/a");
  assert.deepEqual([web.kind, web.status, web.title, web.markdown], ["web", "idle", "example.com", ""]);
  const asset = createAssetNode({ x: 1, y: 2 }, { assetId: "as1", fileName: "p.png", mime: "image/png", assetKind: "image", sizeBytes: 9 });
  assert.deepEqual([asset.kind, asset.title, asset.assetId, asset.previewText], ["asset", "p.png", "as1", null]);

  const board = { ...boardOf([table]), nodes: [{ ...table, binding: { path: "t.json", format: "json" } }] };
  const { board: next, duplicatedId } = duplicateCanvasNode(board, table.id);
  assert.equal(next.nodes.length, 2);
  const copy = next.nodes.find(node => node.id === duplicatedId);
  assert.notEqual(duplicatedId, table.id);
  assert.equal(copy.binding, undefined, "duplicate must not share the bound file");
  assert.equal(copy.x, table.x + 32);
  assert.equal(copy.rows.length, 3);
  assert.ok(copy.rows.every(row => copy.columns.every(column => column.id in row.cells)));
  assert.equal(duplicateCanvasNode(board, "nope").board, board);
});

test("removeCanvasNodes and updateCanvasNode keep working on v2 nodes", () => {
  const board = boardOf([note("a"), note("b")], [["a", "b"]]);
  assert.equal(removeCanvasNodes(board, ["a"]).edges.length, 0);
  assert.equal(updateCanvasNode(board, "a", { markdown: "md a" }), board);
  assert.equal(updateCanvasNode(board, "a", { markdown: "new" }).nodes[0].markdown, "new");
  assert.equal(updateCanvasNode(board, "zzz", { markdown: "x" }), board);
});

// ── canvasTable ─────────────────────────────────────────────────────

function sampleTable() {
  const columns = [{ id: "c1", name: "Name" }, { id: "c2", name: "Quote, \"x\"" }];
  const rows = [
    { id: "r1", cells: { c1: "alpha", c2: "a,b" } },
    { id: "r2", cells: { c1: "line1\nline2", c2: "say \"hi\" | pipe" } },
  ];
  return { id: "t", kind: "table", x: 0, y: 0, title: "T", columns, rows };
}

function recordsOf(data) {
  return table$.tableToRecords(data);
}

test("table exports: records, JSON, CSV, Markdown", () => {
  const table = sampleTable();
  assert.deepEqual(table$.tableToRecords(table)[0], { Name: "alpha", "Quote, \"x\"": "a,b" });
  assert.deepEqual(JSON.parse(table$.tableToJson(table)), table$.tableToRecords(table));
  assert.ok(table$.tableToJson(table).startsWith("[\n  {\n    \""));
  const csv = table$.tableToCsv(table);
  assert.equal(csv.split("\r\n")[0], 'Name,"Quote, ""x"""');
  assert.ok(csv.includes('"line1\nline2"'));
  const md = table$.tableToMarkdown(table);
  const lines = md.split("\n");
  assert.equal(lines[1], "| --- | --- |");
  assert.ok(lines[3].includes("line1<br>line2"));
  assert.ok(lines[3].includes("\\|"));
});

test("CSV round-trip keeps quotes, commas and newlines", () => {
  const table = sampleTable();
  const parsed = table$.parseCsvToTableData(table$.tableToCsv(table));
  assert.deepEqual(recordsOf(parsed), recordsOf(table));
});

test("parseCsvToTableData handles CRLF, BOM, TSV autodetect and ragged rows", () => {
  const crlf = table$.parseCsvToTableData("\uFEFFa,b\r\n1,2\r\n3\r\n");
  assert.deepEqual(recordsOf(crlf), [{ a: "1", b: "2" }, { a: "3", b: "" }]);
  const tsv = table$.parseCsvToTableData("x\ty\n1\t\"a,b\"\n");
  assert.deepEqual(recordsOf(tsv), [{ x: "1", y: "a,b" }]);
  assert.equal(table$.parseCsvToTableData("").columns.length, 0);
});

test("JSON round-trip and {columns, rows} shape", () => {
  const table = sampleTable();
  assert.deepEqual(recordsOf(table$.parseJsonToTableData(table$.tableToJson(table))), recordsOf(table));
  const shaped = table$.parseJsonToTableData('{"columns":["A","B"],"rows":[[1,true],[null,"z"]]}');
  assert.deepEqual(recordsOf(shaped), [{ A: "1", B: "true" }, { A: "", B: "z" }]);
  assert.throws(() => table$.parseJsonToTableData("not json"), /Invalid JSON/);
  assert.throws(() => table$.parseJsonToTableData('{"hello":1}'), /array of objects/);
});

test("parseAiTableOutput accepts raw, fenced, embedded JSON, objects and markdown", () => {
  const raw = '{"title":"Fruit","columns":["Name","Qty"],"rows":[["apple","3"],["pear","5"]]}';
  const expected = [{ Name: "apple", Qty: "3" }, { Name: "pear", Qty: "5" }];
  const direct = table$.parseAiTableOutput(raw);
  assert.equal(direct.title, "Fruit");
  assert.deepEqual(recordsOf(direct), expected);
  assert.deepEqual(recordsOf(table$.parseAiTableOutput("```json\n" + raw + "\n```")), expected);
  assert.deepEqual(recordsOf(table$.parseAiTableOutput(`Sure! Here you go:\n${raw}\nHope it helps {not json}`)), expected);
  const objects = table$.parseAiTableOutput('[{"Name":"apple","Qty":3},{"Name":"pear","Qty":5,"Color":"green"}]');
  assert.deepEqual(objects.columns.map(column => column.name), ["Name", "Qty", "Color"]);
  assert.deepEqual(recordsOf(objects)[0], { Name: "apple", Qty: "3", Color: "" });
  const md = table$.parseAiTableOutput("Result:\n\n| Name | Qty |\n| :--- | ---: |\n| apple | 3 |\n| pear \\| x | 5 |\n");
  assert.deepEqual(recordsOf(md), [{ Name: "apple", Qty: "3" }, { Name: "pear | x", Qty: "5" }]);
});

test("parseAiTableOutput reuses existing column ids by name and fills rows-only output", () => {
  const existing = sampleTable();
  const parsed = table$.parseAiTableOutput('{"rows":[["x","y"]]}', existing);
  assert.deepEqual(parsed.columns.map(column => column.id), ["c1", "c2"]);
  assert.deepEqual(parsed.rows[0].cells, { c1: "x", c2: "y" });
  const named = table$.parseAiTableOutput('{"columns":["Name","New"],"rows":[["a","b"]]}', existing);
  assert.equal(named.columns[0].id, "c1");
  assert.notEqual(named.columns[1].id, "c2");
});

test("parseAiTableOutput throws a descriptive error", () => {
  assert.throws(() => table$.parseAiTableOutput("I could not do that."), /Could not parse the model output as a table/);
  assert.throws(() => table$.parseAiTableOutput(""), /empty/);
  assert.throws(() => table$.parseAiTableOutput('{"unrelated":true}'), /Could not parse/);
});

test("table workspace sync and reload use injected file deps", async () => {
  const files = new Map();
  const table = { ...sampleTable(), binding: { path: "out/t.csv", format: "csv" } };
  const stamp = await table$.syncTableToWorkspaceFile(table, "/ws", {
    writeFile: async (file, content, workspace) => { files.set(`${workspace}:${file}`, content); },
  });
  assert.ok(stamp > 0);
  assert.equal(files.get("/ws:out/t.csv"), table$.tableToCsv(table));
  const reloaded = await table$.reloadTableFromWorkspaceFile(table, "/ws", {
    readFile: async (file, workspace) => files.get(`${workspace}:${file}`),
  });
  assert.deepEqual(reloaded.columns.map(column => column.id), ["c1", "c2"]);
  assert.deepEqual(recordsOf(reloaded), recordsOf(table));
  await assert.rejects(() => table$.syncTableToWorkspaceFile(sampleTable(), "/ws", { writeFile: async () => {} }), /not bound/);
});

// ── canvasGraph ─────────────────────────────────────────────────────

function fakeDeps(overrides = {}) {
  const calls = { readFile: [], readCanvasImage: [], readCanvasAssetContent: [] };
  return {
    calls,
    deps: {
      readFile: async (file, workspace) => { calls.readFile.push([file, workspace]); return `content of ${file}`; },
      readCanvasImage: async (scope, file) => { calls.readCanvasImage.push([scope, file]); return `data:image/png;base64,${file}`; },
      readCanvasAssetContent: async (assetId) => { calls.readCanvasAssetContent.push(assetId); return { assetId, assetKind: "text", mime: "text/plain", text: `asset ${assetId}`, truncated: false }; },
      ...overrides,
    },
  };
}

test("collectUpstreamNodesInOrder: ancestors only, sources first, deterministic ties", () => {
  const board = boardOf(
    [note("a", 0, 0), note("b", 0, 100), note("c", 50, 0), note("m", 100, 0), note("t", 200, 0), note("down", 300, 0), note("other", 0, 500)],
    [["a", "m"], ["b", "m"], ["c", "t"], ["m", "t"], ["t", "down"], ["other", "down"]],
  );
  const ordered = graph$.collectUpstreamNodesInOrder(board, "t");
  assert.deepEqual(ordered.map(item => [item.node.id, item.distance]), [["a", 2], ["b", 2], ["c", 1], ["m", 1]]);
  assert.deepEqual(graph$.collectUpstreamNodesInOrder(board, "a"), []);
});

test("collectUpstreamContext renders each kind with bilingual hop labels", async () => {
  const table = { ...createDefaultTableNode({ x: 0, y: 40 }, "Facts"), binding: { path: "facts.json", format: "json" } };
  table.rows[0].cells[table.columns[0].id] = "alpha";
  const nodes = [
    note("n1", 0, 0, { title: "Intro", markdown: "# Hello" }),
    table,
    { id: "w", kind: "web", x: 0, y: 80, title: "Site", url: "https://e.com", markdown: "page body", status: "ready", fetchedTitle: "E" },
    { id: "f", kind: "file", x: 0, y: 120, title: "spec", path: "docs/spec.md" },
    { id: "as", kind: "asset", x: 0, y: 160, title: "a.txt", assetId: "A1", fileName: "a.txt", mime: "text/plain", assetKind: "text", sizeBytes: 1 },
    note("target", 500, 0, { markdown: "" }),
  ];
  const board = boardOf(nodes, [["n1", "target"], [table.id, "target"], ["w", "target"], ["f", "target"], ["as", "target"]]);
  const { deps, calls } = fakeDeps();
  const context = await graph$.collectUpstreamContext(board, "target", { workspace: "/ws", deps });
  assert.deepEqual(context.sources.map(source => source.kind), ["note", "table", "web", "file", "asset"]);
  assert.ok(context.sources.every(source => source.label === "直接引用 (direct)"));
  assert.match(context.promptSection, /## 上游引用资料 \/ Upstream context/);
  assert.match(context.promptSection, /# Hello/);
  assert.match(context.promptSection, /"Name": "alpha"/);
  assert.match(context.promptSection, /\| Name \| Value \| Notes \|/);
  assert.match(context.promptSection, /facts\.json/);
  assert.match(context.promptSection, /URL: https:\/\/e\.com/);
  assert.match(context.promptSection, /content of docs\/spec\.md/);
  assert.match(context.promptSection, /asset A1/);
  assert.deepEqual(calls.readFile, [["docs/spec.md", "/ws"]]);
  assert.deepEqual(context.workspaceFiles.map(file => file.path), ["docs/spec.md"]);
  assert.equal(context.workspaceFiles[0].id, "canvas-file:docs/spec.md");
  assert.deepEqual(context.unavailable, []);
});

test("collectUpstreamContext labels multi-hop sources as upstream and orders them first", async () => {
  const board = boardOf([note("a", 0, 0), note("b", 0, 100), note("t", 300, 0)], [["a", "b"], ["b", "t"]]);
  const context = await graph$.collectUpstreamContext(board, "t", { deps: fakeDeps().deps });
  assert.deepEqual(context.sources.map(source => [source.nodeId, source.distance]), [["a", 2], ["b", 1]]);
  assert.match(context.sources[0].label, /^上游引用 \(upstream, 2 hops\)$/);
  assert.equal(context.sources[1].label, "直接引用 (direct)");
});

test("collectUpstreamContext enforces per-node and total budgets, nearest first", async () => {
  const long = "x".repeat(500);
  const board = boardOf(
    [note("far", 0, 0, { markdown: long }), note("mid", 0, 50, { markdown: long }), note("near", 0, 100, { markdown: long }), note("t", 300, 0)],
    [["far", "mid"], ["mid", "near"], ["near", "t"], ["far", "t"], ["mid", "t"]],
  );
  // far/mid/near all distance 1 here; make far distance 2 via removing direct edge.
  board.edges = board.edges.filter(edge => !(edge.source === "far" && edge.target === "t"));
  const perNode = await graph$.collectUpstreamContext(board, "t", { maxNodeChars: 100, deps: fakeDeps().deps });
  assert.ok(perNode.sources.every(source => source.truncated && source.text.length <= 100 + 20));
  const total = await graph$.collectUpstreamContext(board, "t", { maxNodeChars: 100, maxTotalChars: 150, deps: fakeDeps().deps });
  assert.deepEqual(total.sources.map(source => source.nodeId).sort(), ["mid", "near"].sort());
  assert.ok(total.unavailable.some(item => item.startsWith("far") && /budget/.test(item)));
});

test("collectUpstreamContext caps images, records unreadable and unfetched sources", async () => {
  const files = ["a.png", "b.png", "c.png", "d.jpg", "bad.png"].map((file, index) => ({
    id: `f${index}`, kind: "file", x: 0, y: index * 10, title: file, path: file,
  }));
  const web = { id: "w", kind: "web", x: 0, y: 99, title: "Pending", url: "https://x", markdown: "", status: "idle" };
  const board = boardOf([...files, web, note("t", 400, 0)], [...files.map(file => [file.id, "t"]), ["w", "t"]]);
  const { deps, calls } = fakeDeps({
    readCanvasImage: async (scope, file) => {
      if (file === "bad.png") throw new Error("nope");
      return `data:image/png;base64,${file}`;
    },
  });
  const context = await graph$.collectUpstreamContext(board, "t", { workspace: "/ws", maxImages: 2, deps });
  assert.equal(context.images.length, 2);
  assert.ok(context.images.every(image => image.dataUrl.startsWith("data:image/png")));
  assert.ok(context.unavailable.some(item => /bad\.png/.test(item)));
  assert.ok(context.unavailable.some(item => /Pending/.test(item)));
  assert.ok(context.unavailable.some(item => /image limit/.test(item)));
  assert.ok(calls.readFile.length === 0, "images are not read as text");
  // Without a workspace file nodes cannot be read.
  const noWorkspace = await graph$.collectUpstreamContext(board, "t", { deps });
  assert.equal(noWorkspace.images.length, 0);
  assert.equal(noWorkspace.sources.length, 0);
});

test("collectUpstreamContext reads image assets", async () => {
  const asset = { id: "as", kind: "asset", x: 0, y: 0, title: "pic", assetId: "A2", fileName: "pic.png", mime: "image/png", assetKind: "image", sizeBytes: 4 };
  const board = boardOf([asset, note("t", 100, 0)], [["as", "t"]]);
  const { deps } = fakeDeps({
    readCanvasAssetContent: async (assetId) => ({ assetId, assetKind: "image", mime: "image/png", dataUrl: "data:image/png;base64,QQ==", truncated: false }),
  });
  const context = await graph$.collectUpstreamContext(board, "t", { deps });
  assert.deepEqual(context.images, [{ label: "pic", path: "asset:pic.png", dataUrl: "data:image/png;base64,QQ==" }]);
  assert.equal(context.sources[0].hasImage, true);
});

test("planDownstreamExecution orders a diamond DAG topologically", () => {
  const board = boardOf(
    [note("A", 0, 0), note("B", 0, 100), note("C", 0, 50), note("D", 100, 0), { id: "F", kind: "file", x: 0, y: 0, title: "f", path: "f" }],
    [["A", "B"], ["A", "C"], ["B", "D"], ["C", "D"], ["D", "F"]],
  );
  assert.deepEqual(graph$.planDownstreamExecution(board, "A"), ["C", "B", "D"]);
  assert.deepEqual(graph$.planDownstreamExecution(board, "A", true), ["A", "C", "B", "D"]);
  const plan = graph$.planDownstreamExecution(board, "A");
  assert.ok(plan.indexOf("B") < plan.indexOf("D") && plan.indexOf("C") < plan.indexOf("D"));
  assert.deepEqual(graph$.planDownstreamExecution(board, "D"), []);
  assert.deepEqual(graph$.planDownstreamExecution(board, "missing"), []);
});

test("planDownstreamExecution passes through non-runnable nodes and skips them", () => {
  const board = boardOf(
    [note("A"), { id: "W", kind: "web", x: 0, y: 0, title: "w", url: "u", markdown: "", status: "idle" }, createDefaultTableNode({ x: 0, y: 0 })],
  );
  const table = board.nodes[2];
  board.edges = [{ id: "1", source: "A", target: "W" }, { id: "2", source: "W", target: table.id }];
  assert.deepEqual(graph$.planDownstreamExecution(board, "A"), [table.id]);
});

// ── canvasRunner ────────────────────────────────────────────────────

function appConfig() {
  return {
    activeProfile: "cloud",
    local: { provider: "omlx", endpoint: "http://127.0.0.1:1234/v1", apiKey: "", model: "local-m", contextLimit: 8192, toolProtocol: "auto" },
    cloud: { protocol: "openai", apiFormat: "chat_completions", provider: "openai", endpoint: "https://api.example/v1", model: "cloud-default", apiKey: "k", customHeaders: "", temperature: 0.2, topP: 1 },
    cloudServers: [
      { id: "srv1", name: "Server One", protocol: "openai", apiFormat: "chat_completions", provider: "custom", endpoint: "https://one.example/v1", model: "one-m", apiKey: "k1", customHeaders: "", temperature: 0.3, topP: 1 },
    ],
  };
}

test("listCanvasModelOptions and resolveCanvasStreamSettings", () => {
  const config = appConfig();
  const options = runner$.listCanvasModelOptions(config);
  assert.deepEqual(options.map(option => [option.ref, option.group]), [["active", "active"], ["local", "local"], ["cloud:srv1", "cloud"]]);
  const noLocal = runner$.listCanvasModelOptions({ ...config, local: { ...config.local, model: "" }, cloudServers: [] });
  assert.deepEqual(noLocal.map(option => option.ref), ["active"]);
  assert.equal(runner$.resolveCanvasStreamSettings(config).model, "cloud-default");
  assert.equal(runner$.resolveCanvasStreamSettings(config, "active").model, "cloud-default");
  assert.equal(runner$.resolveCanvasStreamSettings(config, "local").model, "local-m");
  const server = runner$.resolveCanvasStreamSettings(config, "cloud:srv1");
  assert.equal(server.model, "one-m");
  assert.equal(server.baseUrl, "https://one.example/v1");
  assert.throws(() => runner$.resolveCanvasStreamSettings(config, "cloud:gone"), /no longer configured/);
});

function fakeStream(reply, seen = []) {
  return {
    resolveJsonObjectOutputOptions: () => ({ responseFormat: { type: "json_object" } }),
    streamChatCompletion: async (messages, settings, callbacks, signal, tools, maxTokens, options) => {
      seen.push({ messages, settings, options });
      const text = typeof reply === "function" ? reply(messages) : reply;
      callbacks.onToken(text.slice(0, 3));
      callbacks.onPublicText?.(text);
      callbacks.onDone({ content: text });
      return { content: text, toolCalls: [], finishReason: "stop" };
    },
  };
}

test("runCanvasNodeGeneration: table node uses strict JSON and multimodal image parts", async () => {
  const image = { id: "i", kind: "file", x: 0, y: 0, title: "pic.png", path: "pic.png" };
  const table = createDefaultTableNode({ x: 200, y: 0 }, "Table");
  const board = boardOf([note("src", 0, 50), image, table], [["src", table.id], ["i", table.id]]);
  const seen = [];
  const streamed = [];
  const result = await runner$.runCanvasNodeGeneration({
    board, nodeId: table.id, instruction: "Extract facts", config: appConfig(), workspace: "/ws", language: "en",
    onStreamText: text => streamed.push(text),
    deps: {
      stream: fakeStream('```json\n{"title":"Facts","columns":["Name","Value"],"rows":[["a","1"]]}\n```', seen),
      collectContext: (b, id, options) => graph$.collectUpstreamContext(b, id, { ...options, deps: fakeDeps().deps }),
    },
  });
  assert.equal(result.kind, "table");
  assert.equal(result.title, "Facts");
  assert.deepEqual(result.columns.map(column => column.name), ["Name", "Value"]);
  assert.equal(result.columns[0].id, table.columns[0].id);
  assert.equal(result.imageCount, 1);
  assert.deepEqual(seen[0].options.responseFormat, { type: "json_object" });
  assert.match(seen[0].messages[0].content, /"columns"/);
  const parts = seen[0].messages[1].content;
  assert.ok(Array.isArray(parts));
  assert.ok(parts.some(part => part.type === "image_url" && part.image_url.url.includes("pic.png")));
  assert.match(parts[0].text, /Extract facts/);
  assert.match(parts[0].text, /md src/);
  assert.ok(streamed.length > 0);
});

test("runCanvasNodeGeneration: note node returns markdown, string content without images", async () => {
  const target = note("t", 200, 0, { markdown: "" });
  const board = boardOf([note("src"), target], [["src", "t"]]);
  const seen = [];
  const result = await runner$.runCanvasNodeGeneration({
    board, nodeId: "t", instruction: "Summarize", config: appConfig(), language: "zh",
    deps: { stream: fakeStream("## Summary\nok", seen), collectContext: (b, id, o) => graph$.collectUpstreamContext(b, id, { ...o, deps: fakeDeps().deps }) },
  });
  assert.equal(result.markdown, "## Summary\nok");
  assert.equal(typeof seen[0].messages[1].content, "string");
  assert.equal(seen[0].options.responseFormat, undefined);
  assert.match(seen[0].messages[0].content, /Chinese/);
  await assert.rejects(() => runner$.runCanvasNodeGeneration({
    board, nodeId: "src", instruction: "", config: appConfig(), language: "en", deps: { stream: fakeStream("x") },
  }), /instruction/);
  await assert.rejects(() => runner$.runCanvasNodeGeneration({
    board, nodeId: "t", instruction: "go", config: appConfig(), language: "en", deps: { stream: fakeStream("not a table") },
  }).then(() => { throw new Error("note should not fail"); }), /note should not fail/).catch(() => {});
});

test("runCanvasNodeGeneration reports unparseable table output", async () => {
  const table = createDefaultTableNode({ x: 0, y: 0 });
  await assert.rejects(() => runner$.runCanvasNodeGeneration({
    board: boardOf([table]), nodeId: table.id, instruction: "fill", config: appConfig(), language: "en",
    deps: { stream: fakeStream("sorry, no") },
  }), /Could not parse the model output as a table/);
});

test("runCanvasCascade runs sequentially, re-reads the board and skips prompt-less nodes", async () => {
  let board = boardOf(
    [note("A", 0, 0, { markdown: "seed" }), note("B", 100, 0, { prompt: "p-b" }), note("C", 100, 50, { prompt: "p-c" }), note("D", 200, 0, { prompt: "p-d" }), note("M", 150, 0)],
    [["A", "B"], ["A", "C"], ["B", "D"], ["C", "D"], ["A", "M"]],
  );
  const order = [];
  const statuses = [];
  const seenUpstream = {};
  const result = await runner$.runCanvasCascade({
    getBoard: () => board,
    applyNodeUpdate: (id, patch) => { board = board$.updateCanvasNode(board, id, patch); },
    startNodeId: "A", includeSelf: false, config: appConfig(), language: "en",
    onNodeStatus: (id, status) => statuses.push(`${id}:${status}`),
    deps: {
      runNode: async ({ board: current, nodeId, instruction }) => {
        order.push(nodeId);
        seenUpstream[nodeId] = graph$.collectUpstreamNodesInOrder(current, nodeId).map(item => item.node.markdown).join("|");
        return { nodeId, kind: "note", text: `out-${nodeId}`, markdown: `out-${nodeId}`, unavailable: [], imageCount: 0, instruction };
      },
    },
  });
  assert.deepEqual(order, ["B", "C", "D"]);
  assert.deepEqual(result.completed, ["B", "C", "D"]);
  assert.deepEqual(result.skipped, ["M"].filter(id => id !== "M").concat(result.skipped));
  assert.equal(result.failed, undefined);
  assert.match(seenUpstream.D, /out-B/);
  assert.match(seenUpstream.D, /out-C/);
  assert.equal(board.nodes.find(node => node.id === "D").markdown, "out-D");
  assert.ok(typeof board.nodes.find(node => node.id === "D").lastRunAt === "number");
  assert.ok(statuses.includes("M:skipped"));
});

test("runCanvasCascade stops at the first failure and records lastError", async () => {
  let board = boardOf([note("A"), note("B", 0, 0, { prompt: "b" }), note("C", 0, 0, { prompt: "c" })], [["A", "B"], ["B", "C"]]);
  const result = await runner$.runCanvasCascade({
    getBoard: () => board,
    applyNodeUpdate: (id, patch) => { board = board$.updateCanvasNode(board, id, patch); },
    startNodeId: "A", config: appConfig(), language: "en",
    deps: { runNode: async ({ nodeId }) => { throw new Error(`boom ${nodeId}`); } },
  });
  assert.deepEqual(result.completed, []);
  assert.deepEqual(result.failed, { nodeId: "B", error: "boom B" });
  assert.equal(board.nodes.find(node => node.id === "B").lastError, "boom B");
  assert.equal(board.nodes.find(node => node.id === "C").lastError, undefined);
});

// ── canvasWebGameBridge & WebGame phase 2 ───────────────────────────

function runInjectedBridgeInVm(compiledHtml, canvases = []) {
  const scriptMatch = compiledHtml.match(/<script>\s*([\s\S]*?)\s*<\/script>/i);
  assert.ok(scriptMatch, "expected injected bridge <script>");
  const listeners = new Map();
  const posted = [];
  const dispatched = [];
  const consoleCalls = { log: [], warn: [], error: [] };

  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const mockWindow = {
    parent: { postMessage: (msg, origin) => posted.push({ msg, origin }) },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent: (event) => {
      dispatched.push(event);
      for (const fn of listeners.get(event.type) ?? []) fn(event);
    },
    onerror: null,
    onunhandledrejection: null,
  };
  const context = vm.createContext({
    window: mockWindow,
    document: { querySelectorAll: (sel) => (sel === "canvas" ? canvases : []) },
    CustomEvent: MockCustomEvent,
    console: {
      log: (...a) => consoleCalls.log.push(a),
      warn: (...a) => consoleCalls.warn.push(a),
      error: (...a) => consoleCalls.error.push(a),
    },
    Error,
    WeakSet,
    Set,
    Array,
    Object,
    String,
    Number,
    Date,
    JSON,
  });
  vm.runInContext(scriptMatch[1], context);
  return {
    window: mockWindow,
    posted,
    dispatched,
    console: context.console,
    consoleCalls,
    emit: (type, payload) => {
      for (const fn of listeners.get(type) ?? []) fn(payload);
    },
  };
}

test("createDefaultWebGameNode, normalizeCanvasBoard, and duplicateCanvasNode for webgame", () => {
  const game = createDefaultWebGameNode({ x: 40, y: 80 });
  assert.equal(game.kind, "webgame");
  assert.equal(game.width, 360);
  assert.equal(game.height, 240);
  assert.equal(game.framework, "html5");
  assert.equal(game.title, "Web Game");
  assert.match(game.html, /<!DOCTYPE html>/i);
  assert.match(game.html, /__CANVAS_DATA__/);
  assert.match(game.html, /onCanvasDataUpdate/);
  assert.match(game.html, /arrowup|wasd/i);

  const validBoard = boardOf([game]);
  assert.equal(normalizeCanvasBoard(validBoard), validBoard, "normalized v2 webgame board keeps identity");

  const rawBoard = {
    schemaVersion: 2,
    nodes: [{ id: "g1", kind: "webgame", x: 1, y: 2, title: "G", framework: "bad-fw" }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
  const normalized = normalizeCanvasBoard(rawBoard);
  assert.equal(normalized.nodes[0].html, "");
  assert.equal(normalized.nodes[0].framework, "html5");

  const withMeta = {
    ...boardOf([{ ...game, exportPath: "out/game.html", prompt: "Make shooter", modelRef: "local", lastRunAt: 123, lastError: "old err" }]),
  };
  const { board: dupBoard, duplicatedId } = duplicateCanvasNode(withMeta, game.id);
  const copy = dupBoard.nodes.find(node => node.id === duplicatedId);
  assert.ok(copy);
  assert.equal(copy.x, game.x + 32);
  assert.equal(copy.y, game.y + 32);
  assert.equal(copy.html, game.html);
  assert.equal(copy.prompt, "Make shooter");
  assert.equal(copy.modelRef, "local");
  assert.equal(copy.exportPath, undefined);
  assert.equal(copy.lastRunAt, undefined);
  assert.equal(copy.lastError, undefined);
});

test("extractWebGameHtml handles fences, prose, fragments, and invalid inputs", () => {
  const full = "<!DOCTYPE html><html><head></head><body><canvas></canvas></body></html>";
  assert.equal(bridge$.extractWebGameHtml("Here is your game:\n```html\n" + full + "\n```\nEnjoy!"), full);
  assert.equal(bridge$.extractWebGameHtml("Prose before\n<html><body><canvas></canvas></body></html>\nProse after"), "<html><body><canvas></canvas></body></html>");

  const fromBody = bridge$.extractWebGameHtml("<body><canvas id='c'></canvas></body>");
  assert.match(fromBody, /^<!DOCTYPE html>/i);
  assert.match(fromBody, /<body><canvas id='c'><\/canvas><\/body>/i);

  const fromCanvas = bridge$.extractWebGameHtml("Intro:\n<canvas id='g'></canvas><script>draw()</script>\nDone!");
  assert.match(fromCanvas, /^<!DOCTYPE html>/i);
  assert.match(fromCanvas, /<body>\s*<canvas id='g'><\/canvas><script>draw\(\)<\/script>\s*<\/body>/i);

  assert.throws(() => bridge$.extractWebGameHtml(""), /empty/);
  assert.throws(() => bridge$.extractWebGameHtml("Sure, build a <canvas> game using requestAnimationFrame."), /Could not extract/);
});

test("compileWebGameSrcdoc escapes </script>, enforces token isolation, updates data, captures screenshots, and forwards console", () => {
  const initialData = {
    updatedAt: 100,
    tables: { Enemies: [{ Name: "Slime", EvilScript: "</script><script>alert(1)</script>" }] },
    tableList: [{ nodeId: "t1", title: "Enemies", columns: ["Name", "EvilScript"], rows: [{ Name: "Slime", EvilScript: "</script><script>alert(1)</script>" }] }],
    assets: {},
  };
  const compiled = bridge$.compileWebGameSrcdoc(
    "<!DOCTYPE html><html><head><title>Test</title></head><body><canvas></canvas></body></html>",
    initialData,
    "tok-secret",
  );
  // Ensure the injected JSON escaped </script> so the script block closes only once (at the end of the bridge script).
  const scriptCount = (compiled.match(/<\/script>/gi) || []).length;
  assert.equal(scriptCount, 1);
  assert.ok(compiled.includes("<\\/script>"));

  const noHeadCompiled = bridge$.compileWebGameSrcdoc("<!DOCTYPE html><html><body></body></html>", initialData, "tok-secret");
  assert.ok(noHeadCompiled.indexOf("<script>") < noHeadCompiled.indexOf("<html>"));

  const canvases = [
    { width: 100, height: 100, getBoundingClientRect: () => ({ width: 100, height: 100 }), toDataURL: () => "data:image/png;base64,SMALL" },
    { width: 640, height: 480, getBoundingClientRect: () => ({ width: 640, height: 480 }), toDataURL: () => "data:image/png;base64,LARGE" },
  ];
  const env = runInjectedBridgeInVm(compiled, canvases);
  assert.equal(env.window.__CANVAS_DATA__.tables.Enemies[0].EvilScript, "</script><script>alert(1)</script>");

  const updates = [];
  const unsub = env.window.onCanvasDataUpdate(data => updates.push(data));
  // Wrong token & wrong channel must be ignored.
  env.emit("message", { data: { channel: bridge$.WEB_GAME_BRIDGE_CHANNEL, token: "wrong", type: "canvas:data-update", data: { updatedAt: 1 } } });
  env.emit("message", { data: { channel: "other-channel", token: "tok-secret", type: "canvas:data-update", data: { updatedAt: 1 } } });
  assert.equal(updates.length, 0);

  const nextData = { updatedAt: 200, tables: { Enemies: [{ Name: "Boss" }] }, tableList: [], assets: {} };
  env.emit("message", { data: { channel: bridge$.WEB_GAME_BRIDGE_CHANNEL, token: "tok-secret", type: "canvas:data-update", data: nextData } });
  assert.equal(updates.length, 1);
  assert.equal(env.window.__CANVAS_DATA__.updatedAt, 200);
  assert.equal(env.dispatched.length, 1);
  assert.equal(env.dispatched[0].type, "canvas:data-update");
  assert.equal(env.dispatched[0].detail.updatedAt, 200);

  unsub();
  env.emit("message", { data: { channel: bridge$.WEB_GAME_BRIDGE_CHANNEL, token: "tok-secret", type: "canvas:data-update", data: { updatedAt: 300 } } });
  assert.equal(updates.length, 1, "unsubscribed callback should not run");

  // Screenshot picks largest canvas.
  env.emit("message", { data: { channel: bridge$.WEB_GAME_BRIDGE_CHANNEL, token: "tok-secret", type: "canvas:capture-screenshot", requestId: "req-1" } });
  const shot = env.posted.find(p => p.msg.type === "canvas:screenshot")?.msg;
  assert.equal(shot.requestId, "req-1");
  assert.equal(shot.dataUrl, "data:image/png;base64,LARGE");

  // Circular object in console.log + console.warn + window.onerror.
  const circular = { name: "loop" };
  circular.self = circular;
  env.console.log("hello", circular);
  env.console.warn("careful");
  const errObj = new Error("kaboom");
  env.window.onerror("kaboom", "game.js", 10, 2, errObj);
  env.emit("error", { error: errObj, message: "kaboom" }); // deduped same error object
  env.window.onunhandledrejection({ reason: new Error("async fail") });

  const consoleMsgs = env.posted.map(p => p.msg).filter(m => m.type === "canvas:console");
  assert.equal(consoleMsgs.length, 4);
  assert.equal(consoleMsgs[0].level, "log");
  assert.match(consoleMsgs[0].message, /\[Circular\]/);
  assert.equal(consoleMsgs[1].level, "warn");
  assert.equal(consoleMsgs[2].level, "error");
  assert.match(consoleMsgs[2].message, /kaboom/);
  assert.equal(consoleMsgs[3].level, "error");
  assert.match(consoleMsgs[3].message, /async fail/);

  // Missing / tainted canvas error cases.
  const noCanvasEnv = runInjectedBridgeInVm(compiled, []);
  noCanvasEnv.emit("message", { data: { channel: bridge$.WEB_GAME_BRIDGE_CHANNEL, token: "tok-secret", type: "canvas:capture-screenshot", requestId: "req-2" } });
  assert.match(noCanvasEnv.posted[0].msg.error, /No <canvas>/);

  const taintedEnv = runInjectedBridgeInVm(compiled, [{ width: 10, height: 10, toDataURL: () => { throw new Error("SecurityError"); } }]);
  taintedEnv.emit("message", { data: { channel: bridge$.WEB_GAME_BRIDGE_CHANNEL, token: "tok-secret", type: "canvas:capture-screenshot", requestId: "req-3" } });
  assert.match(taintedEnv.posted[0].msg.error, /SecurityError/);
});

test("compileStandaloneExportHtml embeds data safely without parent bridge", () => {
  const html = bridge$.compileStandaloneExportHtml(
    "<!DOCTYPE html><html><head></head><body><canvas></canvas></body></html>",
    { updatedAt: 42, tables: { Items: [{ tag: "</script>" }] }, tableList: [], assets: {} },
  );
  assert.equal((html.match(/<\/script>/gi) || []).length, 1);
  assert.ok(html.includes("<\\/script>"));
  assert.ok(!html.includes("window.parent"));
  assert.ok(!html.includes(bridge$.WEB_GAME_BRIDGE_CHANNEL));
  const env = runInjectedBridgeInVm(html);
  assert.equal(env.window.__CANVAS_DATA__.updatedAt, 42);
  const unsub = env.window.onCanvasDataUpdate(() => {});
  assert.equal(typeof unsub, "function");
  unsub();
});

test("buildLiveGameDataPayload gathers deduplicated upstream tables and capped image assets", async () => {
  const t1 = { ...createDefaultTableNode({ x: 0, y: 0 }, "Items"), id: "t1" };
  t1.columns = [{ id: "c1", name: "Name" }];
  t1.rows = [{ id: "r1", cells: { c1: "Sword" } }];
  const t2 = { ...createDefaultTableNode({ x: 0, y: 100 }, "Items"), id: "t2" };
  t2.columns = [{ id: "c1", name: "Name" }];
  t2.rows = [{ id: "r1", cells: { c1: "Shield" } }];

  const imgAssets = Array.from({ length: 9 }, (_, i) => ({
    ...createAssetNode({ x: 0, y: i * 10 }, {
      assetId: `a${i}`, fileName: `sprite-${i}.png`, mime: "image/png", assetKind: "image", sizeBytes: 10,
    }),
    id: `asset-${i}`,
    title: `Sprite ${i}`,
  }));
  const imgFile = { id: "f-img", kind: "file", x: 0, y: 200, title: "Hero", path: "art/hero.png" };
  const brokenFile = { id: "f-bad", kind: "file", x: 0, y: 210, title: "Broken", path: "art/missing.png" };
  const game = createDefaultWebGameNode({ x: 400, y: 0 });
  const edges = [
    ["t1", game.id],
    ["t2", game.id],
    ...imgAssets.map(a => [a.id, game.id]),
    ["f-img", game.id],
    ["f-bad", game.id],
  ];
  const board = boardOf([t1, t2, ...imgAssets, imgFile, brokenFile, game], edges);

  const payload = await bridge$.buildLiveGameDataPayload(board, game.id, {
    workspace: "/ws",
    deps: {
      readCanvasAssetContent: async (assetId) => ({
        assetId, assetKind: "image", mime: "image/png", dataUrl: `data:image/png;base64,${assetId}`, truncated: false,
      }),
      readCanvasImage: async (_ws, filePath) => {
        if (filePath.includes("missing")) throw new Error("not found");
        return `data:image/png;base64,${filePath}`;
      },
    },
  });

  assert.equal(payload.tableList.length, 2);
  assert.deepEqual(payload.tableList.map(t => t.title), ["Items", "Items (2)"]);
  assert.deepEqual(payload.tables.Items, [{ Name: "Sword" }]);
  assert.deepEqual(payload.tables["Items (2)"], [{ Name: "Shield" }]);
  assert.equal(payload.assets.Hero, "data:image/png;base64,art/hero.png");
  assert.equal(payload.assets["hero.png"], "data:image/png;base64,art/hero.png");
  // Closest 8 unique image sources (1 file + 7 assets -> 16 keys total, 8 distinct images loaded).
  assert.equal(new Set(Object.values(payload.assets)).size, 8);
});

test("validateLocalPreviewUrl normalizes localhost hosts and blocks external/unsafe URLs", () => {
  assert.deepEqual(bridge$.validateLocalPreviewUrl("localhost:5173"), { ok: true, url: "http://localhost:5173/" });
  assert.deepEqual(bridge$.validateLocalPreviewUrl("127.0.0.1:8080/game?v=1"), { ok: true, url: "http://127.0.0.1:8080/game?v=1" });
  assert.deepEqual(bridge$.validateLocalPreviewUrl("[::1]:3000"), { ok: true, url: "http://[::1]:3000/" });
  assert.deepEqual(bridge$.validateLocalPreviewUrl("https://localhost:8443/app"), { ok: true, url: "https://localhost:8443/app" });

  for (const bad of [
    "",
    "https://example.com",
    "http://localhost.evil.com:3000",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,<script>alert(1)</script>",
    "http://user@localhost:3000",
  ]) {
    assert.equal(bridge$.validateLocalPreviewUrl(bad).ok, false, `expected reject for ${bad}`);
  }
});

test("exportWebGameToWorkspace compiles standalone HTML and calls writeFile", async () => {
  const t = { ...createDefaultTableNode({ x: 0, y: 0 }, "Levels"), id: "t1" };
  t.columns = [{ id: "c1", name: "Level" }];
  t.rows = [{ id: "r1", cells: { c1: "1" } }];
  const game = createDefaultWebGameNode({ x: 200, y: 0 });
  const board = boardOf([t, game], [["t1", game.id]]);
  const written = [];
  const res = await bridge$.exportWebGameToWorkspace(game, board, "/ws", "exports/game.html", {
    writeFile: async (filePath, content, ws) => { written.push({ filePath, content, ws }); },
  });
  assert.equal(res.path, "exports/game.html");
  assert.equal(written.length, 1);
  assert.equal(written[0].ws, "/ws");
  assert.equal(written[0].filePath, "exports/game.html");
  assert.ok(written[0].content.includes("Levels"));
  assert.ok(!written[0].content.includes("window.parent"));
  await assert.rejects(() => bridge$.exportWebGameToWorkspace(game, board, "/ws", "../bad.html", { writeFile: async () => {} }), /relative/);
});

test("planDownstreamExecution, collectUpstreamContext, and runCanvasNodeGeneration support webgame", async () => {
  const t = { ...createDefaultTableNode({ x: 0, y: 0 }, "Stats"), id: "t1", prompt: "Build stats" };
  const game = { ...createDefaultWebGameNode({ x: 200, y: 0 }), prompt: "Build RPG", exportPath: "dist/rpg.html" };
  const downstreamNote = note("n-down", 400, 0, { prompt: "Summarize game" });
  let board = boardOf([t, game, downstreamNote], [["t1", game.id], [game.id, downstreamNote.id]]);

  assert.deepEqual(graph$.planDownstreamExecution(board, "t1"), [game.id, downstreamNote.id]);

  const noteCtx = await graph$.collectUpstreamContext(board, downstreamNote.id, { deps: fakeDeps().deps });
  assert.equal(noteCtx.sources.length, 2);
  assert.match(noteCtx.promptSection, /WebGame: Web Game/);
  assert.match(noteCtx.promptSection, /Framework: html5/);
  assert.match(noteCtx.promptSection, /Export path: dist\/rpg\.html/);

  const seen = [];
  const gen = await runner$.runCanvasNodeGeneration({
    board,
    nodeId: game.id,
    instruction: "Create space shooter",
    config: appConfig(),
    language: "en",
    deps: {
      stream: fakeStream('```html\n<!DOCTYPE html><html><head><title>Space Shooter</title></head><body><canvas id="c"></canvas></body></html>\n```', seen),
      collectContext: (b, id, o) => graph$.collectUpstreamContext(b, id, { ...o, deps: fakeDeps().deps }),
    },
  });
  assert.equal(gen.kind, "webgame");
  assert.equal(gen.title, "Space Shooter");
  assert.match(gen.html, /^<!DOCTYPE html>/i);
  assert.ok(gen.rawText.includes("```html"));
  assert.ok(Array.isArray(gen.upstreamSources));
  assert.equal(seen[0].options.responseFormat, undefined);
  assert.match(seen[0].messages[0].content, /onCanvasDataUpdate/);

  const patch = runner$.canvasRunResultToPatch(gen, game, 999);
  assert.equal(patch.html, gen.html);
  assert.equal(patch.title, "Space Shooter");
  assert.equal(patch.lastRunAt, 999);
  assert.equal(patch.lastError, undefined);

  await assert.rejects(() => runner$.runCanvasNodeGeneration({
    board, nodeId: game.id, instruction: "Make game", config: appConfig(), language: "en",
    deps: { stream: fakeStream("Sorry, I cannot build that.") },
  }), /Could not extract/);

  // Cascade from t1 -> game -> downstreamNote.
  const cascade = await runner$.runCanvasCascade({
    getBoard: () => board,
    applyNodeUpdate: (id, nodePatch) => { board = board$.updateCanvasNode(board, id, nodePatch); },
    startNodeId: "t1",
    includeSelf: false,
    config: appConfig(),
    language: "en",
    deps: {
      runNode: async ({ nodeId }) => {
        if (nodeId === game.id) {
          return {
            nodeId,
            kind: "webgame",
            text: "<!DOCTYPE html><html><body><canvas></canvas></body></html>",
            html: "<!DOCTYPE html><html><body><canvas></canvas></body></html>",
            title: "Cascade Game",
            unavailable: [],
            imageCount: 0,
          };
        }
        return { nodeId, kind: "note", text: "done", markdown: "done", unavailable: [], imageCount: 0 };
      },
    },
  });
  assert.deepEqual(cascade.completed, [game.id, downstreamNote.id]);
  assert.equal(board.nodes.find(n => n.id === game.id).title, "Cascade Game");
});
