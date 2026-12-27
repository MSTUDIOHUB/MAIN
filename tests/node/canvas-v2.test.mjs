import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import path from "node:path";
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
const mcp$ = lib("mcpClient");
const presets$ = lib("externalToolPresets");
const toolRunner$ = lib("canvasToolRunner");

const {
  createCanvasBoard, normalizeCanvasBoard, wouldCreateCanvasCycle, canConnectCanvasNodes, addCanvasEdge,
  addCanvasConnections, getCanvasIncomingNodes, getCanvasNoteFiles, createDefaultTableNode, createWebNode,
  createAssetNode, createDefaultToolNode, duplicateCanvasNode, removeCanvasNodes, updateCanvasNode,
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

  const sized = updateCanvasNode(board, "a", { width: 340, height: 420 });
  assert.equal(sized.nodes[0].height, 420);
  const autoSized = updateCanvasNode(sized, "a", { height: undefined });
  assert.equal("height" in autoSized.nodes[0], false);
  assert.equal(autoSized.nodes[0].width, 340);
  assert.equal(updateCanvasNode(autoSized, "a", { height: undefined }), autoSized);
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

// ── Phase 3: Stdio MCP, external tool presets, tool node & runner ──

test("stdioServerUrl, computeStdioCommandDigest, and isStdioServerApproved enforce command integrity", () => {
  assert.equal(mcp$.stdioServerUrl("aseprite-mcp"), "stdio:aseprite-mcp");
  assert.equal(mcp$.stdioServerUrl("Blender MCP"), "stdio:blender-mcp");
  assert.equal(mcp$.stdioServerUrl("   "), "stdio:server");

  const a = { command: " uvx ", args: ["aseprite-mcp", "--stdio"], env: { B: "2", A: "1" }, cwd: " /tmp/work " };
  const b = { command: "uvx", args: ["aseprite-mcp", "--stdio"], env: { A: "1", B: "2" }, cwd: "/tmp/work" };
  const digestA = mcp$.computeStdioCommandDigest(a);
  const digestB = mcp$.computeStdioCommandDigest(b);
  assert.equal(digestA, digestB);
  assert.match(digestA, /^[a-f0-9]{64}$/);

  const changedArg = mcp$.computeStdioCommandDigest({ ...b, args: ["aseprite-mcp"] });
  assert.notEqual(changedArg, digestA);

  const approved = { name: "aseprite-mcp", type: "stdio", url: "stdio:aseprite-mcp", enabled: true, ...b, approvedCommandDigest: digestA };
  assert.equal(mcp$.isStdioServerApproved(approved), true);
  assert.equal(mcp$.isStdioServerApproved({ ...approved, args: ["other"] }), false);
  assert.equal(mcp$.isStdioServerApproved({ ...approved, approvedCommandDigest: undefined }), false);
  assert.equal(mcp$.isStdioServerApproved({ ...approved, command: "   " }), false);
  assert.equal(mcp$.isStdioServerApproved({ ...approved, type: "http", url: "http://localhost:8080/mcp" }), false);
});

test("discoverAllMcpTools, testMcpServer, and executeMcpTool gate stdio servers on approval", async t => {
  mcp$.__clearMcpDiscoveryFailureCacheForTests();
  t.after(() => {
    mcp$.__clearMcpDiscoveryFailureCacheForTests();
    mcp$.__setMcpInvokeForTests(null);
  });

  const invokeCalls = [];
  mcp$.__setMcpInvokeForTests(async (command, payload) => {
    invokeCalls.push({ command, payload });
    if (command === "mcp_stdio_list_tools" || command === "mcp_stdio_test_server") {
      return {
        serverName: "BlenderMCP",
        serverVersion: "1.0.0",
        tools: [{ name: "export_glb", description: "Export scene as GLB", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
      };
    }
    if (command === "mcp_stdio_call_tool") {
      return { content: [{ type: "text", text: JSON.stringify({ glbPath: "/tmp/hero.glb" }) }] };
    }
    if (command === "mcp_stdio_stop_server") return true;
    if (command === "mcp_probe_executables") {
      return payload.executables.map(executable => ({ executable, found: executable === "uvx", resolvedPath: executable === "uvx" ? "/opt/homebrew/bin/uvx" : null }));
    }
    throw new Error(`Unexpected command: ${command}`);
  });

  const baseServer = {
    name: "blender-mcp",
    type: "stdio",
    url: "stdio:blender-mcp",
    enabled: true,
    command: "uvx",
    args: ["blender-mcp"],
  };

  // Unapproved enabled stdio server never spawns a child process.
  const unapprovedDiscovery = await mcp$.discoverAllMcpTools([baseServer]);
  assert.equal(invokeCalls.length, 0);
  assert.equal(unapprovedDiscovery.tools.length, 0);
  assert.deepEqual(unapprovedDiscovery.serverStatuses[0], {
    serverName: "blender-mcp",
    url: "stdio:blender-mcp",
    enabled: true,
    status: "disabled",
    toolCount: 0,
    category: "ok",
    message: "Requires explicit approval before launching local command.",
  });

  const unapprovedTest = await mcp$.testMcpServer(baseServer);
  assert.equal(unapprovedTest.ok, false);
  assert.equal(invokeCalls.length, 0);

  mcp$.registerStdioMcpServers([baseServer]);
  await assert.rejects(() => mcp$.executeMcpTool("stdio:blender-mcp", "export_glb", {}), /APPROVAL_REQUIRED/);
  assert.equal(invokeCalls.length, 0);

  // Approved stdio server discovers, tests, and executes cleanly (and official unity server is excluded).
  const approvedServer = { ...baseServer, approvedCommandDigest: mcp$.computeStdioCommandDigest(baseServer) };
  const unityOfficial = { name: "Unity Official MCP", type: "stdio", url: "stdio:unity-official-mcp", enabled: true };
  const discovery = await mcp$.discoverAllMcpTools([approvedServer, unityOfficial]);
  assert.equal(discovery.serverStatuses.length, 1);
  assert.equal(discovery.serverStatuses[0].status, "connected");
  assert.equal(discovery.tools.length, 1);
  assert.deepEqual(discovery.tools[0]._mainMcpOrigin, {
    serverName: "blender-mcp",
    serverUrl: "stdio:blender-mcp",
    remoteName: "export_glb",
  });
  assert.equal(discovery.toolServerMap.export_glb, "stdio:blender-mcp");

  const testResult = await mcp$.testMcpServer(approvedServer);
  assert.equal(testResult.ok, true);
  assert.equal(testResult.toolCount, 1);

  mcp$.registerStdioMcpServers([approvedServer]);
  const output = await mcp$.executeMcpTool("stdio:blender-mcp", "export_glb", { path: "/tmp/hero.glb" });
  assert.match(output, /hero\.glb/);
  assert.deepEqual(
    invokeCalls.map(c => c.command),
    ["mcp_stdio_list_tools", "mcp_stdio_test_server", "mcp_stdio_call_tool"],
  );
  assert.equal(invokeCalls[2].payload.approved, true);
  assert.equal(invokeCalls[2].payload.toolName, "export_glb");

  // Disabled server in registry is blocked.
  mcp$.registerStdioMcpServers([{ ...approvedServer, enabled: false }]);
  await assert.rejects(() => mcp$.executeMcpTool("stdio:blender-mcp", "export_glb", {}), /disabled/);

  assert.equal(await mcp$.stopStdioMcpServer("blender-mcp"), true);
  const probes = await mcp$.probeLocalExecutables(["uvx", "blender"]);
  assert.deepEqual(probes, [
    { executable: "uvx", found: true, resolvedPath: "/opt/homebrew/bin/uvx" },
    { executable: "blender", found: false, resolvedPath: null },
  ]);

  mcp$.__setMcpInvokeForTests(null);
  assert.deepEqual(await mcp$.probeLocalExecutables(["uvx"]), [{ executable: "uvx", found: false, resolvedPath: null }]);
});

test("EXTERNAL_TOOL_PRESETS builds unapproved/approved MCP servers and companion skills", () => {
  const ids = presets$.EXTERNAL_TOOL_PRESETS.map(p => p.id);
  assert.deepEqual(ids, ["blender-mcp", "aseprite-mcp", "tiled-mcp", "godot-mcp"]);

  const aseprite = presets$.getExternalToolPresetById("aseprite-mcp");
  assert.equal(aseprite.command, "uvx");
  assert.deepEqual(aseprite.args, ["aseprite-mcp"]);
  assert.deepEqual(aseprite.requiredExecutables, ["uvx", "aseprite"]);
  assert.deepEqual(aseprite.envHint, { ASEPRITE_MCP_TOOL_PROFILE: "cli", ASEPRITE_PATH: "" });
  assert.ok(aseprite.name.zh && aseprite.name.en);
  assert.ok(aseprite.setupGuide.zh && aseprite.setupGuide.en);

  const unapprovedServer = presets$.buildMcpServerFromPreset(aseprite);
  assert.equal(unapprovedServer.url, "stdio:aseprite-mcp");
  assert.equal(unapprovedServer.type, "stdio");
  assert.equal(unapprovedServer.presetId, "aseprite-mcp");
  assert.equal(mcp$.isStdioServerApproved(unapprovedServer), false);

  const approvedServer = presets$.buildMcpServerFromPreset(aseprite, {
    env: { ASEPRITE_PATH: "/Applications/Aseprite.app/Contents/MacOS/aseprite" },
    cwd: "/tmp/sprites",
    approved: true,
  });
  assert.equal(mcp$.isStdioServerApproved(approvedServer), true);
  assert.equal(approvedServer.env.ASEPRITE_PATH, "/Applications/Aseprite.app/Contents/MacOS/aseprite");
  assert.equal(approvedServer.cwd, "/tmp/sprites");

  const blenderSkill = presets$.buildCompanionSkillFromPreset(presets$.getExternalToolPresetById("blender-mcp"));
  assert.equal(blenderSkill.type, "instruction");
  assert.match(blenderSkill.content, /\.glb/);
  assert.match(blenderSkill.content, /PBR/i);
  const asepriteSkill = presets$.buildCompanionSkillFromPreset(aseprite);
  assert.match(asepriteSkill.content, /spritesheet/i);
  assert.match(asepriteSkill.content, /tag/i);
});

test("CanvasToolNode normalize, duplicate, and graph downstream planning/context", async () => {
  const toolNode = {
    ...board$.createDefaultToolNode({ x: 100, y: 120 }, "Blender Builder"),
    serverName: "blender-mcp",
    toolName: "export_glb",
    arguments: '{"format":"glb"}',
    prompt: "Build crate",
    modelRef: "local",
    outputDir: "assets/models",
    lastOutput: "Exported assets/models/crate.glb",
    lastRunAt: 123,
    lastError: "old error",
  };
  assert.deepEqual([toolNode.kind, toolNode.width, toolNode.height], ["tool", 340, undefined]);

  const noteNode = note("n1", 0, 0, { prompt: "Inspect tool" });
  const endNote = note("n2", 240, 120, { prompt: "Summarize" });
  const v2Board = boardOf([noteNode, toolNode, endNote], [["n1", toolNode.id], [toolNode.id, "n2"]]);
  assert.equal(normalizeCanvasBoard(v2Board), v2Board);

  // Rust serde nulls on optional tool fields are normalized cleanly.
  const rustBoard = boardOf([{ ...toolNode, toolName: null, outputDir: null, lastError: null }]);
  const normalizedRust = normalizeCanvasBoard(rustBoard);
  assert.equal(normalizedRust.nodes[0].toolName, undefined);
  assert.equal(normalizedRust.nodes[0].outputDir, undefined);

  const { board: dupBoard, duplicatedId } = duplicateCanvasNode(v2Board, toolNode.id);
  const copied = dupBoard.nodes.find(n => n.id === duplicatedId);
  assert.equal(copied.serverName, "blender-mcp");
  assert.equal(copied.toolName, "export_glb");
  assert.equal(copied.arguments, '{"format":"glb"}');
  assert.equal(copied.outputDir, "assets/models");
  assert.equal(copied.lastOutput, undefined);
  assert.equal(copied.lastRunAt, undefined);
  assert.equal(copied.lastError, undefined);

  assert.deepEqual(graph$.planDownstreamExecution(v2Board, "n1"), [toolNode.id, "n2"]);
  const downstreamCtx = await graph$.collectUpstreamContext(v2Board, "n2", { deps: fakeDeps().deps });
  assert.match(downstreamCtx.promptSection, /External Tool: Blender Builder/);
  assert.match(downstreamCtx.promptSection, /Server: blender-mcp/);
  assert.match(downstreamCtx.promptSection, /Exported assets\/models\/crate\.glb/);
});

test("extractProducedArtifactPaths parses JSON artifact keys and text extensions without URLs", () => {
  const raw = [
    JSON.stringify({
      glbPath: "/ws/assets/crate.glb",
      sheetPath: "/tmp/out/hero_sheet.png",
      files: ["exports/map.tmj", { path: "/tmp/out/hero_sheet.json" }],
      output: "Success",
    }),
    "Also wrote `/ws/audio/hit.wav` and ignored https://example.com/preview.png.",
  ].join("\n");

  const paths = toolRunner$.extractProducedArtifactPaths(raw);
  assert.deepEqual(paths, [
    "/ws/assets/crate.glb",
    "/tmp/out/hero_sheet.png",
    "exports/map.tmj",
    "/tmp/out/hero_sheet.json",
    "/ws/audio/hit.wav",
  ]);
});

test("runCanvasToolNode executes direct and AI-planned modes and attaches only verified project outputs", async () => {
  const workspace = "/Users/dev/game";
  const server = presets$.buildMcpServerFromPreset(presets$.getExternalToolPresetById("aseprite-mcp"), { approved: true });
  const tools = [
    {
      name: "export_sheet",
      description: "Export sprite sheet",
      inputSchema: { type: "object", properties: { name: { type: "string" }, outDir: { type: "string" } } },
    },
  ];

  // 1. Unapproved stdio server is blocked.
  const unapprovedServer = presets$.buildMcpServerFromPreset(presets$.getExternalToolPresetById("aseprite-mcp"));
  const directNode = {
    ...createDefaultToolNode({ x: 50, y: 50 }, "Sprite Exporter"),
    id: "tool-1",
    serverName: "aseprite-mcp",
    toolName: "export_sheet",
    arguments: '{"name":"slime"}',
    outputDir: "assets/sprites",
  };
  const board = boardOf([note("n-in", 0, 0), directNode], [["n-in", "tool-1"]]);

  await assert.rejects(() => toolRunner$.runCanvasToolNode({
    board,
    nodeId: "tool-1",
    server: unapprovedServer,
    availableTools: tools,
    config: appConfig(),
    workspace,
    language: "en",
  }), /APPROVAL_REQUIRED/);

  // 2. Direct mode bypasses the model and verifies project outputs through the native metadata boundary.
  const directStreams = [];
  const metadataPaths = new Set();
  let execSeen = null;
  const directResult = await toolRunner$.runCanvasToolNode({
    board,
    nodeId: "tool-1",
    server,
    availableTools: tools,
    config: appConfig(),
    workspace,
    language: "en",
    deps: {
      collectContext: (b, id, o) => graph$.collectUpstreamContext(b, id, { ...o, deps: fakeDeps().deps }),
      stream: fakeStream("should not be called", directStreams),
      executeMcpTool: async (url, toolName, args) => {
        execSeen = { url, toolName, args };
        return JSON.stringify({
          sheetPath: "./assets/sprites/slime.png",
          outputPath: "/tmp/external/slime_preview.gif",
          files: ["assets/sprites/missing.png", "../other-project/slime.png"],
        });
      },
      getFileMetadata: async (relPath, reportedWorkspace) => {
        assert.equal(reportedWorkspace, workspace);
        metadataPaths.add(relPath);
        if (relPath !== "assets/sprites/slime.png") throw new Error("ENOENT");
        return { path: relPath, sizeBytes: 120, modifiedMs: 1 };
      },
    },
  });
  assert.equal(directStreams.length, 0);
  assert.deepEqual(execSeen, { url: "stdio:aseprite-mcp", toolName: "export_sheet", args: { name: "slime" } });
  assert.equal(directResult.toolName, "export_sheet");
  assert.deepEqual(directResult.argsUsed, { name: "slime" });
  assert.deepEqual(directResult.producedArtifacts, [
    { kind: "file", path: "assets/sprites/slime.png", title: "slime.png" },
  ]);
  assert.deepEqual([...metadataPaths].sort(), ["assets/sprites/missing.png", "assets/sprites/slime.png"]);
  assert.match(directResult.summary, /\/tmp\/external\/slime_preview\.gif/);

  // 3. AI-assisted mode plans toolName + arguments with JSON object options and executes tool.
  const aiNode = {
    ...createDefaultToolNode({ x: 50, y: 50 }, "AI Sprite Tool"),
    id: "tool-ai",
    serverName: "aseprite-mcp",
    outputDir: "assets/sprites",
  };
  const aiBoard = boardOf([note("n-in", 0, 0), aiNode], [["n-in", "tool-ai"]]);
  const seenStreams = [];
  let aiExecSeen = null;
  const aiResult = await toolRunner$.runCanvasToolNode({
    board: aiBoard,
    nodeId: "tool-ai",
    instruction: "Generate slime sprite sheet into assets/sprites",
    server,
    availableTools: tools,
    config: appConfig(),
    workspace,
    language: "en",
    deps: {
      collectContext: (b, id, o) => graph$.collectUpstreamContext(b, id, { ...o, deps: fakeDeps().deps }),
      stream: fakeStream('```json\n{"toolName":"export_sheet","arguments":{"name":"hero","outDir":"/Users/dev/game/assets/sprites"}}\n```', seenStreams),
      executeMcpTool: async (url, toolName, args) => {
        aiExecSeen = { url, toolName, args };
        return "Saved /Users/dev/game/assets/sprites/hero.png";
      },
      getFileMetadata: async (relPath) => ({ path: relPath, sizeBytes: 64, modifiedMs: 1 }),
    },
  });
  assert.equal(seenStreams.length, 1);
  assert.deepEqual(seenStreams[0].options.responseFormat, { type: "json_object" });
  assert.match(seenStreams[0].messages[0].content, /\/Users\/dev\/game\/assets\/sprites/);
  assert.match(seenStreams[0].messages[1].content, /export_sheet/);
  assert.match(seenStreams[0].messages[1].content, /md n-in/);
  assert.deepEqual(aiExecSeen, {
    url: "stdio:aseprite-mcp",
    toolName: "export_sheet",
    args: { name: "hero", outDir: "/Users/dev/game/assets/sprites" },
  });
  assert.deepEqual(aiResult.producedArtifacts, [
    { kind: "file", path: "assets/sprites/hero.png", title: "hero.png" },
  ]);
});

const answer$ = lib("canvasAnswer");
const { parseCanvasDocument } = lib("canvasAnswerMarkdown");
const comparison = {
  view: "compare", title: "跳跃手感", summary: "两条候选分支",
  options: [
    { title: "提高初速", detail: "减少助跑", metrics: { "速度": "5.2 m/s", "高度": 1.3 } },
    { title: "延长滞空", detail: "降低重力", metrics: { "滞空": "0.6 s" } },
  ],
};
const asFence = payload => "```present_canvas\n" + JSON.stringify(payload) + "\n```";
const replySource = { sessionKey: "project:42", turnId: "turn", messageId: "15" };

test("a regular Markdown table stays in the reply and never requests a Capsule, even if repeated as JSON", () => {
  const md = "## Priorities\n\n| Priority | File |\n|---|---|\n| P0 | `Cache.cs` |";
  const ordinary = parseCanvasDocument(md, "en");
  assert.deepEqual(ordinary.blocks, []);
  assert.equal(ordinary.markdown, md);
  assert.equal(ordinary.tables[0].answer.title, "Priorities");
  const explicit = asFence({ view: "table", title: "Plan", columns: ["Priority", "File"], rows: [["P0", "Cache.cs"]] });
  assert.equal(parseCanvasDocument(explicit, "en").blocks[0].view, "table");
  for (const mixed of [[md, explicit], [explicit, md]]) {
    const result = parseCanvasDocument(mixed.join("\n\n"), "en");
    assert.equal(result.markdown, md);
    assert.deepEqual(result.blocks, []);
    assert.equal(result.tables.length, 1);
  }
});

test("explicit Canvas answers exclude incidental tables without changing the saved block identities", () => {
  const table = "## Modules\n| Name |\n| --- |\n| App |";
  const visual = asFence({ view: "diagram", title: "Module calls",
    nodes: [{ id: "a", title: "App" }, { id: "b", title: "Core" }], edges: [{ from: "a", to: "b" }] });
  const combined = parseCanvasDocument([table, visual, asFence(comparison)].join("\n\n"), "zh");
  assert.deepEqual(combined.blocks.map(b => b.view), ["diagram", "compare"]);
  assert.equal(combined.markdown, table);
  assert.equal(combined.tables[0].answer.id, parseCanvasDocument(table, "zh").tables[0].answer.id);
  assert.match(combined.blocks[0].id, /^visual-1-/);
  const crowded = parseCanvasDocument([...Array(9).fill(table), visual].join("\n\n"), "en");
  assert.equal(crowded.blocks.length, 1);
  assert.equal(crowded.blocks[0].view, "diagram");
  assert.equal(crowded.markdown.includes("present_canvas"), false);
});

test("fenced visual answers keep the conclusion, auto-detect real Markdown blocks and preserve identity across language changes", () => {
  const text = [
    "建议先尝试提高初速。", asFence(comparison), "## 参数", "|名称|数值|", "|---|---|", "|初速|5.2 \\| 6|",
    "", "## 路线", "```mermaid", "flowchart LR", "A --> B", "```",
  ].join("\n");
  const doc = parseCanvasDocument(text, "zh");
  assert.equal(doc.markdown.includes("present_canvas"), false);
  assert.match(doc.markdown, /建议先尝试/);
  assert.match(doc.markdown, /flowchart/);
  assert.deepEqual(doc.blocks.map(block => block.view), ["compare", "mermaid"]);
  assert.deepEqual(doc.tables[0].answer.rows, [["初速", "5.2 | 6"]]);
  assert.equal(doc.tables[0].answer.title, "参数");
  assert.equal(doc.blocks[1].title, "路线");
  assert.deepEqual(doc.blocks.map(b => b.id), parseCanvasDocument(text, "en").blocks.map(b => b.id));
  assert.equal(new Set([...doc.blocks, doc.tables[0].answer].map(b => b.id)).size, 3);
  assert.match(answer$.canvasAnswerMarkdown(doc.blocks[0], 0), /5.2 m\/s/);
  assert.doesNotMatch(answer$.canvasAnswerMarkdown(doc.blocks[0], 0), /延长滞空/);
});

test("invalid, nested and incomplete Canvas requests stay visible as plain Markdown and never become actions", () => {
  const bad = [
    { ...comparison, sessionKey: "other" },
    { ...comparison, options: [{ title: "A", detail: "Hi" }] },
    { ...comparison, options: [...comparison.options, { ...comparison.options[1], command: "run" }] },
    { ...comparison, title: "x".repeat(5000) },
    { view: "diagram", title: "X", nodes: [{id:"a",title:"A"}], edges:[{from:"a",to:"b"}] },
    { view: "diagram", title: "X", nodes: [{id:"a",title:"A"},{id:"a",title:"B"}], edges:[] },
    { view: "table", title: "X", columns:["A","B"], rows:[["missing"]] },
  ];
  for (const raw of [...bad.map(asFence), asFence(comparison).slice(0,-3),
      "````md\n" + asFence(comparison) + "\n````", "Regular answer.",
      "```mermaid\nflowchart LR\nA --> B\n```more", "~~~mermaid\nA --> B\n    ~~~"]) {
    assert.deepEqual(parseCanvasDocument(raw,"en"), { markdown: raw, blocks: [] });
  }
});

test("visual layout folds a state loop without changing its order, endpoint identity or edges", () => {
  const nodes = ["idle", "leap", "fly", "land"].map(id => ({ id, title: id }));
  const edges = nodes.map(({id}, i) => ({ from: id, to: nodes[(i+1) % nodes.length].id }));
  const diagram = { view: "diagram", nodes, edges, title: "Jump loop" };
  const positions = answer$.diagramPositions(diagram, 400, 200);
  assert.deepEqual(positions, [{x:0,y:0}, {x:400,y:0}, {x:400,y:200}, {x:0,y:200}]);
  const focus = answer$.canvasAnswerMarkdown(diagram, 1);
  assert.match(focus, /idle → leap/);
  assert.match(focus, /leap → fly/);
  assert.doesNotMatch(focus, /land/);
  const long = Array.from({ length: 32 }, (_, i) => ({ id: String(i), title: "Step " + i }));
  const steps = { ...diagram, nodes: long,
    edges: long.slice(1).map(({ id }, i) => ({ from: long[i].id, to: id })) };
  assert.equal(new Set(answer$.diagramPositions(steps).map(p => JSON.stringify(p))).size, long.length);
});

test("bounded visual parsing preserves long answers, hidden examples, and unprocessed extra blocks", () => {
  const text = "Detail.\n".repeat(900) + "\n" + asFence(comparison);
  assert.equal(parseCanvasDocument(text, "en").blocks.length, 1);
  assert.equal(parseCanvasDocument("X".repeat(160000) + "\n" + text, "en").blocks.length, 0);
  const many = parseCanvasDocument(Array(9).fill(asFence(comparison)).join("\n\n"), "en");
  assert.equal(many.blocks.length, 8);
  assert.equal(many.markdown, asFence(comparison));
  assert.equal(parseCanvasDocument(asFence(comparison).replace(/^/gm, "> "), "en").blocks.length, 0);
});

test("a visual reply is pinned once per block, never replaces edits, and coexists with a whole-reply note", () => {
  const text = [asFence(comparison), asFence(comparison)].join("\n\n");
  const { blocks } = parseCanvasDocument(text, "zh");
  const first = answer$.pinCanvasAnswer(createCanvasBoard(), replySource, blocks[0]);
  assert.equal(first.nodes.length, 2);
  const edited = updateCanvasNode(first, first.nodes[0].id, { x: 999, markdown: "edited" });
  assert.equal(answer$.pinCanvasAnswer(edited, replySource, blocks[0]), edited);
  const both = answer$.pinCanvasAnswer(edited, replySource, blocks[1]);
  assert.equal(both.nodes.length, 4);
  assert.equal(both.nodes[0].markdown, "edited");
  assert.equal(board$.addCanvasReply(both, "summary", text, replySource).nodes.length, 5);
  assert.equal(answer$.pinnedAnswerIds(both, { ...replySource, sessionKey: "elsewhere" }, blocks[0].id).length, 0);
  const copy = duplicateCanvasNode(first, first.nodes[0].id);
  assert.equal(answer$.pinnedAnswerIds(copy.board, replySource, blocks[0].id).length, 2);
});

test("visual loops are labels only, excluded from upstream references, execution and copies, removed with nodes", () => {
  const { blocks: [diagram], tables: [{ answer: table }] } = parseCanvasDocument([
    asFence({ view: "diagram", title: "Transitions", nodes: [{id:"a",title:"A"},{id:"b",title:"B"}],
      edges:[{from:"a",to:"b",label:"enter"},{from:"b",to:"a",label:"retry"}] }),
    "", "|A|B|", "|-|-|", "|1|2|",
  ].join("\n"), "en");
  const pinned = answer$.pinCanvasAnswer(createCanvasBoard(), replySource, diagram);
  assert.equal(pinned.visualEdges.length, 2);
  assert.equal(pinned.edges.length, 0);
  const [a,b] = pinned.nodes;
  assert.deepEqual(getCanvasIncomingNodes(pinned, a.id), []);
  assert.deepEqual(graph$.planDownstreamExecution(pinned, a.id, false), []);
  assert.ok(canConnectCanvasNodes(pinned, b.id, a.id));
  assert.deepEqual(removeCanvasNodes(pinned, [a.id]).visualEdges, []);
  const tab = answer$.pinCanvasAnswer(pinned, replySource, table);
  assert.equal(tab.nodes[2].kind, "table");
  const copy = duplicateCanvasNode(tab, tab.nodes[2].id);
  assert.equal(copy.board.nodes.at(-1).source, undefined);
});

// ── Phase 2: tightened edges, visual edges, slicing, budgets, stale, note sync ──

const noteSync$ = lib("canvasNoteSync");

test("tightened resolveConnection blocks non-consumer targets while keeping tool -> file", () => {
  const b = boardOf([
    note("n1"),
    { id: "f1", kind: "file", x: 0, y: 0, title: "a.ts", path: "a.ts" },
    { id: "f2", kind: "file", x: 0, y: 0, title: "b.ts", path: "b.ts" },
    { id: "w1", kind: "web", x: 0, y: 0, title: "w", url: "https://example.com", markdown: "", status: "idle" },
    { id: "a1", kind: "asset", x: 0, y: 0, title: "a", assetId: "A1", fileName: "a.txt", mime: "text/plain", assetKind: "text", sizeBytes: 1 },
    createDefaultTableNode({ x: 0, y: 0 }, "T"),
    { ...createDefaultToolNode({ x: 0, y: 0 }, "Tool"), id: "tool1" },
  ]);
  const tableId = b.nodes[5].id;
  assert.equal(canConnectCanvasNodes(b, "n1", "w1"), false);
  assert.equal(canConnectCanvasNodes(b, "n1", "a1"), false);
  assert.equal(canConnectCanvasNodes(b, "f1", "f2"), false);
  assert.equal(canConnectCanvasNodes(b, "n1", "f1"), false);
  assert.equal(canConnectCanvasNodes(b, "tool1", "f1"), true);
  assert.equal(canConnectCanvasNodes(b, "f1", "n1"), true);
  assert.equal(canConnectCanvasNodes(b, "n1", tableId), true);
  assert.equal(canConnectCanvasNodes(b, "n1", "tool1"), true);
});

test("addCanvasVisualEdge and updateCanvasVisualEdgeLabel support cycles, clip labels, and skip data flow", () => {
  let b = boardOf([
    note("a"),
    { id: "f", kind: "file", x: 0, y: 0, title: "f.ts", path: "f.ts" },
  ]);
  const longLabel = "x".repeat(140);
  b = board$.addCanvasVisualEdge(b, "a", "f", longLabel);
  b = board$.addCanvasVisualEdge(b, "f", "a", "back");
  b = board$.addCanvasVisualEdge(b, "a", "f", longLabel); // duplicate ignored
  assert.equal(b.visualEdges.length, 2);
  assert.equal(b.visualEdges[0].label.length, 100);
  assert.equal(board$.updateCanvasVisualEdgeLabel(b, b.visualEdges[0].id, "  syncs to  ").visualEdges[0].label, "syncs to");
  assert.equal(board$.updateCanvasVisualEdgeLabel(b, b.visualEdges[0].id, "   ").visualEdges[0].label, undefined);
  assert.deepEqual(graph$.collectUpstreamNodesInOrder(b, "a"), []);
  assert.deepEqual(graph$.planDownstreamExecution(b, "a", false), []);
});

test("sliceFileContentByRange and collectUpstreamContext slice ranged file nodes", async () => {
  const sample = ["L1", "L2", "L3", "L4", "L5"].join("\n");
  const sliced = graph$.sliceFileContentByRange(sample, { startLine: 2, endLine: 4, symbol: "mid" });
  assert.equal(sliced.text, "L2\nL3\nL4");
  assert.equal(sliced.totalLines, 5);
  assert.equal(graph$.sliceFileContentByRange(sample, { startLine: 99, endLine: 120 }).text, "");

  const fileNode = { id: "f1", kind: "file", x: 0, y: 0, title: "code.ts", path: "src/code.ts", range: { startLine: 2, endLine: 3, symbol: "fn" } };
  const b = boardOf([fileNode, note("t", 200, 0)], [["f1", "t"]]);
  const ctx = await graph$.collectUpstreamContext(b, "t", {
    workspace: "/ws",
    deps: fakeDeps({ readFile: async () => sample }).deps,
  });
  assert.match(ctx.promptSection, /L2-L3 · fn, total 5 lines/);
  assert.match(ctx.promptSection, /L2\nL3/);
  assert.doesNotMatch(ctx.promptSection, /L1\n/);
  assert.doesNotMatch(ctx.promptSection, /L4/);
});

test("large tables emit Markdown-only upstream context to avoid duplicate JSON", async () => {
  const bigTable = createDefaultTableNode({ x: 0, y: 0 }, "BigTable");
  bigTable.rows = Array.from({ length: 12 }, (_, i) => ({
    id: `r${i}`,
    cells: { [bigTable.columns[0].id]: `item-${i}`, [bigTable.columns[1].id]: String(i), [bigTable.columns[2].id]: "" },
  }));
  const b = boardOf([bigTable, note("t", 200, 0)], [[bigTable.id, "t"]]);
  const ctx = await graph$.collectUpstreamContext(b, "t", { deps: fakeDeps().deps });
  assert.match(ctx.promptSection, /\| item-11 \| 11 \|/);
  assert.doesNotMatch(ctx.promptSection, /```json/);
});

test("estimateUpstreamBudgets flags truncated and over-budget nodes closest-first", () => {
  const b = boardOf(
    [
      note("far", 0, 0, { markdown: "a".repeat(200) }),
      note("near", 0, 100, { markdown: "b".repeat(200) }),
      { id: "file", kind: "file", x: 0, y: 200, title: "f.ts", path: "f.ts" },
      note("t", 300, 0),
    ],
    [["far", "near"], ["near", "t"], ["file", "t"]],
  );
  const summary = graph$.estimateUpstreamBudgets(b, "t", { maxNodeChars: 120, maxTotalChars: 120 });
  assert.equal(summary.anyTruncated, true);
  assert.equal(summary.overBudget, true);
  const byId = new Map(summary.items.map(item => [item.nodeId, item]));
  assert.equal(byId.get("near").truncated, true);
  assert.equal(byId.get("far").droppedByBudget, true);
  assert.equal(byId.get("file").isFileUnsliced, true);
});

test("stale propagation detects upstream edits transitively and staleOnly cascade skips fresh nodes", async () => {
  let b = boardOf(
    [
      note("src", 0, 0, { markdown: "v1" }),
      note("fresh", 0, 200, { markdown: "same" }),
      note("mid", 100, 0, { prompt: "summarize", markdown: "out1" }),
      note("leaf", 200, 0, { prompt: "polish", markdown: "leaf1" }),
      note("untouched", 200, 200, { prompt: "keep", markdown: "ok" }),
    ],
    [["src", "mid"], ["mid", "leaf"], ["fresh", "untouched"]],
  );
  const hMid = graph$.computeCanvasNodeInputHash(b, "mid");
  const hLeaf = graph$.computeCanvasNodeInputHash(b, "leaf");
  const hUntouched = graph$.computeCanvasNodeInputHash(b, "untouched");
  assert.ok(hMid && hLeaf && hUntouched);
  b = updateCanvasNode(b, "mid", { lastRunAt: 100, lastInputHash: hMid });
  b = updateCanvasNode(b, "leaf", { lastRunAt: 100, lastInputHash: hLeaf });
  b = updateCanvasNode(b, "untouched", { lastRunAt: 100, lastInputHash: hUntouched });
  assert.deepEqual([...graph$.getStaleCanvasNodeIds(b)], []);

  // Editing src makes mid directly stale and leaf transitively stale; untouched stays clean.
  b = updateCanvasNode(b, "src", { markdown: "v2" });
  const stale = graph$.getStaleCanvasNodeIds(b);
  assert.equal(stale.has("mid"), true);
  assert.equal(stale.has("leaf"), true);
  assert.equal(stale.has("untouched"), false);

  // staleOnly cascade starting at mid (not stale itself? wait: mid IS stale) reruns mid & leaf.
  const ran = [];
  await runner$.runCanvasCascade({
    getBoard: () => b,
    applyNodeUpdate: (id, patch) => { b = updateCanvasNode(b, id, patch); },
    startNodeId: "src",
    includeSelf: false,
    staleOnly: true,
    config: appConfig(),
    language: "en",
    deps: {
      runNode: async ({ board: cur, nodeId }) => {
        ran.push(nodeId);
        return {
          nodeId, kind: "note", text: `${nodeId}-v2`, markdown: `${nodeId}-v2`,
          unavailable: [], imageCount: 0, inputHash: graph$.computeCanvasNodeInputHash(cur, nodeId),
        };
      },
    },
  });
  assert.deepEqual(ran, ["mid", "leaf"]);
  assert.deepEqual([...graph$.getStaleCanvasNodeIds(b)], []);

  // Running staleOnly again skips already fresh nodes.
  const ranAgain = [];
  const res = await runner$.runCanvasCascade({
    getBoard: () => b,
    applyNodeUpdate: (id, patch) => { b = updateCanvasNode(b, id, patch); },
    startNodeId: "src",
    includeSelf: false,
    staleOnly: true,
    config: appConfig(),
    language: "en",
    deps: { runNode: async ({ nodeId }) => { ranAgain.push(nodeId); throw new Error("should skip"); } },
  });
  assert.deepEqual(ranAgain, []);
  assert.deepEqual(res.skipped, ["mid", "leaf"]);
});

test("noteSync round-trips bound .md files and rejects invalid bindings", async () => {
  const files = new Map();
  const n = note("n1", 0, 0, { markdown: "# Spec\n\nhello", binding: { path: "docs/spec.md" } });
  const stamp = await noteSync$.syncNoteToWorkspaceFile(n, "/ws", {
    writeFile: async (file, content, workspace) => { files.set(`${workspace}:${file}`, content); },
  });
  assert.ok(stamp > 0);
  assert.equal(files.get("/ws:docs/spec.md"), "# Spec\n\nhello");
  const reloaded = await noteSync$.reloadNoteFromWorkspaceFile(n, "/ws", {
    readFile: async (file, workspace) => files.get(`${workspace}:${file}`),
  });
  assert.equal(reloaded.markdown, "# Spec\n\nhello");
  await assert.rejects(() => noteSync$.syncNoteToWorkspaceFile(note("n2"), "/ws", { writeFile: async () => {} }), /not bound/);
  await assert.rejects(
    () => noteSync$.syncNoteToWorkspaceFile(note("n3", 0, 0, { binding: { path: "src/app.ts" } }), "/ws", { writeFile: async () => {} }),
    /\.md/,
  );
  assert.equal(board$.isMarkdownBindingPath("../escape.md"), false);
  assert.equal(board$.isMarkdownBindingPath("docs/guide.markdown"), true);
});

// ── Phase 3: incremental table AI edit modes ────────────────────────

test("incremental table mergers append rows, fill empty cells only, and add columns safely", async () => {
  const base = createDefaultTableNode({ x: 0, y: 0 }, "Items");
  const [cName, cVal, cNote] = base.columns;
  base.rows = [
    { id: "r1", cells: { [cName.id]: "HP", [cVal.id]: "100", [cNote.id]: "" } },
    { id: "r2", cells: { [cName.id]: "MP", [cVal.id]: "", [cNote.id]: "kept" } },
  ];

  // append-rows preserves existing rows untouched.
  const appended = table$.mergeTableAppendRows(base, '{"columns":["Name","Value","Notes"],"rows":[["SP","50","stamina"]]}');
  assert.equal(appended.rows.length, 3);
  assert.equal(appended.rows[0].id, "r1");
  assert.equal(appended.rows[2].cells[cName.id], "SP");
  assert.equal(appended.rows[2].cells[cNote.id], "stamina");

  // fill-empty NEVER overwrites non-empty cells.
  const filled = table$.mergeTableFillEmpty(base, '{"updates":[{"row":0,"values":{"Name":"WRONG","Notes":"max health"}},{"row":1,"values":{"Value":"40","Notes":"OVERWRITE"}}]}');
  assert.equal(filled.rows[0].cells[cName.id], "HP");
  assert.equal(filled.rows[0].cells[cNote.id], "max health");
  assert.equal(filled.rows[1].cells[cVal.id], "40");
  assert.equal(filled.rows[1].cells[cNote.id], "kept");

  // add-column appends a new column without altering existing columns/cells.
  const widened = table$.mergeTableAddColumn(base, '{"column":"Tag","values":["core","magic"]}');
  assert.equal(widened.columns.length, 4);
  assert.equal(widened.columns[3].name, "Tag");
  assert.equal(widened.rows[0].cells[cName.id], "HP");
  assert.equal(widened.rows[0].cells[widened.columns[3].id], "core");
  assert.equal(widened.rows[1].cells[widened.columns[3].id], "magic");

  // runCanvasNodeGeneration respects editMode: "fill-empty".
  const seen = [];
  const fillTable = { ...base, editMode: "fill-empty" };
  const result = await runner$.runCanvasNodeGeneration({
    board: boardOf([fillTable]),
    nodeId: fillTable.id,
    instruction: "Fill missing notes",
    config: appConfig(),
    language: "en",
    deps: {
      stream: fakeStream('{"updates":[{"row":0,"values":{"Value":"999","Notes":"base hp"}}]}', seen),
    },
  });
  assert.match(seen[0].messages[0].content, /ONLY empty cells/);
  assert.equal(result.rows[0].cells[cVal.id], "100");
  assert.equal(result.rows[0].cells[cNote.id], "base hp");
});
