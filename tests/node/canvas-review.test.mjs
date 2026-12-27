import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { analyzeStructure, withStructure, structureText, structureMatches } = load("src/lib/canvasStructure.ts");
const {
  analyzeReview, buildBrokenLinksHandoff, buildReviewFixHandoff, buildStaleDocsHandoff, editModeCommand,
} = load("src/lib/canvasStructureReview.ts");
const { readStructure } = load("src/lib/canvasExperiments.ts");
const { evaluateCanvas } = load("src/lib/canvasCompute.ts");
const { parseCanvasDocument } = load("src/lib/canvasAnswerMarkdown.ts");

const request = { view: "structure", title: "Review", symbol: "Game.App.Initialize", review: true };
const initial = readStructure(request, "en").nodes[0];
const baseline = {
  capturedAt: 1000, scope: "", revision: "a".repeat(64), skipped: 0, ambiguous: 0, truncated: false,
  editor: "Tuanjie 2022.3", assemblies: [],
  files: ["Core/App.cs", "Core/Entry.cs", "Core/IModule.cs", "Tests/EditMode/CoreTests.cs"]
    .map((path, i) => ({ path, assembly: null, digest: String(i).repeat(64) })),
  types: ["App", "Entry", "IModule", "CoreTests"].map((name, file) => ({
    file, name, line: 2, namespace: "Game", kind: file === 2 ? "interface" : "class", arity: 0,
    methods: file === 3 ? [["Starts", 5], ["RollsBack", 12], ["Helper", 25]] : [["Initialize", 7]],
    methodHashes: file === 3 ? ["1", "2", "3"] : ["abc"],
    ...(file === 3 ? { tests: [[0, 0], [1, 0]] } : {}),
  })),
  links: [
    [1, 0, "calls", 10, "Awake", "Initialize"], [0, 2, "calls", 12, "Initialize", "Shutdown"],
    [3, 0, "calls", 6, "Starts", "Initialize"], [3, 0, "calls", 13, "RollsBack", "Initialize"],
    [3, 0, "calls", 26, "Helper", "Initialize"], [3, 0, "calls", 8, "Starts", "Shutdown"],
  ],
};
const scan = (node, data) => ({ ...node, ...withStructure(node, data) });
const ready = scan(initial, baseline);
const names = ["Game.CoreTests.Starts", "Game.CoreTests.RollsBack"];
const report = { revision: baseline.revision, finishedAt: 1033, cases: { [names[0]]: ["passed"], [names[1]]: ["failed"] } };
const changed = structuredClone(baseline);
changed.types[0].methodHashes[0] = "def";
changed.files[0].digest = "e".repeat(64);
changed.links.splice(1, 1);
changed.revision = "b".repeat(64);
changed.capturedAt = 2000;

test("Markdown opens review only and cannot choose a program, baseline, output or verdict", () => {
  const parse = extra => parseCanvasDocument("```present_canvas\n" + JSON.stringify({ ...request, ...extra }) + "\n```", "en");
  const node = parse({}).blocks[0].graph.nodes[0];
  assert.equal(node.review, true);
  assert.equal(node.snapshot, undefined);
  assert.equal(node.report, undefined);
  for (const extra of [{ review: "true" }, { review: { run: true } }, { names }, { baseline }, { report },
    { command: "unity test" }, { permissionApproval: {} }, { metric: "failures" }, { snapshot: baseline }]) {
    assert.equal(parse(extra).blocks.length, 0);
  }
});

test("review finds attributed direct callers independently of the editor filter and never claims code coverage", () => {
  assert.equal(ready.includeExtras, false);
  const review = analyzeReview(ready);
  assert.deepEqual(review.related.map(r => r.test.name), names);
  assert.deepEqual(review.related.map(r => r.line), [6, 13]);
  assert.ok(review.related.every(r => r.test.eligible && r.test.result === "pending"));
  assert.ok(review.sites.find(r => r.from === "CoreTests.Helper"));
  assert.equal(editModeCommand(names), "unity test . --mode EditMode --filter 'Game.CoreTests.Starts;Game.CoreTests.RollsBack'");
  const unbound = { ...baseline, editor: undefined };
  assert.ok(analyzeReview(scan(initial, unbound)).related.every(r => !r.test.eligible));
  const ambiguous = { ...baseline, types: [...baseline.types, baseline.types[3]] };
  assert.ok(analyzeReview(scan(initial, ambiguous)).related.every(r => !r.test.eligible));
  assert.match(structureText(ready, analyzeStructure(ready), "en"), /No run for this snapshot/);
  assert.equal(analyzeReview({ ...ready, method: undefined }).related.length, 2);
});

test("review search includes tests without changing the ordinary structure filter or its output", () => {
  const query = "CoreTests.RollsBack";
  const normal = analyzeStructure({ ...ready, review: false, metric: "failures" });
  const review = analyzeStructure(ready);
  assert.deepEqual(structureMatches(normal, query), []);
  assert.equal(review.count, normal.count);
  assert.deepEqual(structureMatches(review, query), [{ id: 3, method: "RollsBack", line: 12, rank: 1 }]);
});

test("going back to the graph before the first change still keeps the review baseline", () => {
  const normal = scan(readStructure({ ...request, review: false }, "en").nodes[0], baseline);
  assert.equal(scan(normal, changed).baseline, undefined);
  const returned = scan({ ...ready, review: false }, changed);
  assert.equal(returned.baseline, baseline);
  assert.equal(analyzeReview({ ...returned, review: true }).files.length, 1);
});

test("a body-only edit and removed call survive rescans and reordering, with stale results kept out of the quote", () => {
  const after = scan({ ...ready, report }, changed);
  const review = analyzeReview(after);
  assert.deepEqual(review.files.map(f => [f.path, f.change, f.members.map(m => m.method)]),
    [["Core/App.cs", "modified", ["Initialize"]]]);
  assert.deepEqual(review.sites.filter(r => r.change).map(r => [r.change, r.to, r.line]), [["removed", "IModule.Shutdown", 12]]);
  assert.ok(review.related.every(r => r.test.result === "stale"));
  assert.equal(after.baseline, baseline);
  const text = structureText(after, analyzeStructure(after), "zh");
  assert.match(text, /旧快照结果已过期/);
  assert.match(text, /IModule.Shutdown.*12（基线）/);
  assert.doesNotMatch(text, /\[通过\]|\[失败\]/);
  const reindexed = { ...changed, types: [...changed.types].reverse(), files: [...changed.files],
    links: changed.links.map(([a,b,...rest]) => [3-a,3-b,...rest]) };
  const rescan = scan(after, reindexed);
  assert.equal(rescan.focus, 3);
  assert.equal(rescan.baseline, baseline);
  assert.equal(analyzeReview(rescan).sites.filter(r => r.change).length, 1);
  assert.deepEqual(analyzeReview(scan(rescan, baseline)).files, []);
  const back = scan({ ...rescan, baseline: undefined }, baseline);
  assert.equal(analyzeReview(back).sites.find(r => r.change).change, "added");
  assert.deepEqual(analyzeReview(scan(after, { ...changed, skipped: 1 })).files, []);
});

test("file-only edits, additions and removals do not become false method changes", () => {
  const next = structuredClone(baseline);
  next.revision = "9".repeat(64);
  next.files[0].digest = "8".repeat(64);
  next.types[0].methods[0][1] += 3;
  next.files[1].path = "Core/NewEntry.cs";
  const result = analyzeReview(scan(ready, next));
  assert.deepEqual(result.files.map(f => [f.path,f.change,f.members.length]), [
    ["Core/App.cs", "modified", 0], ["Core/Entry.cs", "removed", 1], ["Core/NewEntry.cs", "added", 1],
  ]);
  assert.equal(result.files[1].members[0].focus, undefined);
  const old = { ...baseline, revision: undefined };
  assert.equal(scan({ ...ready, snapshot: old }, changed).baseline, undefined);
});

test("the failed test count drives checks only for a complete, fresh run of related cases", () => {
  const evaluate = node => evaluateCanvas({
    nodes: [node, { id: "ok", kind: "check", op: "eq", threshold: 0 }],
    edges: [{ id: "link", source: "structure", target: "ok", targetHandle: "value" }],
  });
  assert.equal(evaluate(ready).get("structure").value, 2);
  const wired = { ...ready, metric: "failures", report };
  assert.equal(evaluate(wired).get("structure").value, 1);
  assert.equal(evaluate(wired).get("ok").value, false);
  const green = { ...report, cases: { ...report.cases, [names[1]]: ["passed"] } };
  assert.equal(evaluate({ ...wired, report: green }).get("ok").value, true);
  for (const node of [
    { ...wired, report: undefined }, { ...wired, report: { ...green, cases: { [names[0]]: ["passed"] } } },
    ...["inconclusive", "skipped"].map(outcome => ({ ...wired, report: { ...green, cases: { ...green.cases, [names[1]]: [outcome] } } })),
    scan({ ...wired, report: green }, changed), { ...wired, focus: undefined, method: undefined, report: green },
  ]) {
    assert.equal(evaluate(node).get("structure").value, null);
    assert.equal(evaluate(node).get("ok").error, "testing");
  }
});

test("review entry points count methods while TestCase variants count individually in the result", () => {
  const data = structuredClone(baseline);
  data.types[3].tests[1][1] = 3;
  const browse = analyzeReview({ ...ready, focus: undefined, method: undefined, snapshot: data });
  assert.deepEqual(browse.targets, [{ focus: 0, method: "Initialize", count: 2 }]);
  const review = { ...ready, snapshot: data, report };
  assert.equal(analyzeReview(review).failures, null, "a one-case report cannot represent three variants");
  const cases = { ...report.cases, [names[1]]: ["passed", "failed", "failed"] };
  const resolved = { ...review, report: { ...report, cases } };
  assert.equal(analyzeReview(resolved).failures, 2);
  assert.equal(analyzeReview(resolved).outcomes.length, 4);
  const text = structureText(resolved, analyzeStructure(resolved), "en");
  assert.match(text, /2 passed · 2 failed/);
  assert.match(text, /\[1 passed · 2 failed\] Game.CoreTests.RollsBack × 3/);
  const partial = { ...review, report: { ...report, cases: { [names[1]]: ["passed", "skipped", "inconclusive"] } } };
  const quote = structureText(partial, analyzeStructure(partial), "zh");
  assert.match(quote, /1 通过 · 0 失败 · 1 跳过 · 1 未定 · 1 个方法未运行/);
  assert.equal(analyzeReview(partial).failures, null);
});

test("review handoff builders bundle failed tests, stale docs, and broken links with deduped files", () => {
  const failingReport = {
    ...report,
    summaries: { [names[1]]: "Expected true to equal false\n  at RollsBack line 15" },
  };
  const fixNode = { ...ready, report: failingReport };
  assert.equal(buildReviewFixHandoff(ready, "en"), null);
  const fix = buildReviewFixHandoff(fixNode, "en");
  assert.ok(fix);
  assert.match(fix.prompt, /Game\.App\.Initialize/);
  assert.match(fix.prompt, /Game\.CoreTests\.RollsBack/);
  assert.match(fix.prompt, /Expected true to equal false/);
  assert.deepEqual(fix.filePaths, ["Core/App.cs", "Tests/EditMode/CoreTests.cs", "Core/Entry.cs"]);

  const mdBase = {
    domain: "markdown",
    capturedAt: 1000,
    scope: "docs",
    revision: "1".repeat(64),
    skipped: 0,
    ambiguous: 0,
    truncated: false,
    assemblies: [],
    files: [
      { path: "docs/guide.md", assembly: null, digest: "a".repeat(64) },
      { path: "src/app.ts", assembly: null, digest: "b".repeat(64) },
    ],
    types: [
      { file: 0, name: "Guide", line: 1, namespace: "", kind: "doc", arity: 0, methods: [["Overview", 1]], methodHashes: ["h1"] },
      { file: 1, name: "app.ts", line: 1, namespace: "", kind: "code", arity: 0, methods: [], methodHashes: [] },
    ],
    links: [[0, 1, "references", 8, "Overview", ""]],
    brokenLinks: [{ source: 0, target: "docs/missing.md", reason: "missing_file", line: 14 }],
  };
  const mdNow = structuredClone(mdBase);
  mdNow.revision = "2".repeat(64);
  mdNow.files[1].digest = "c".repeat(64);
  const mdReq = { kind: "structure", domain: "markdown", path: "docs", includeExtras: false, relation: "all", baseline: mdBase, snapshot: mdNow };
  const staleDocs = buildStaleDocsHandoff(mdReq, "zh");
  assert.ok(staleDocs);
  assert.match(staleDocs.prompt, /docs\/guide\.md/);
  assert.match(staleDocs.prompt, /src\/app\.ts:8/);
  assert.deepEqual(staleDocs.filePaths, ["docs/guide.md", "src/app.ts"]);

  const broken = buildBrokenLinksHandoff(mdReq, "zh");
  assert.ok(broken);
  assert.match(broken.prompt, /docs\/guide\.md:L14/);
  assert.match(broken.prompt, /docs\/missing\.md/);
  assert.deepEqual(broken.filePaths, ["docs/guide.md"]);
});
