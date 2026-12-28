import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { readVisualizeChart, chartSummary, chartSelection, chartScale } = load("src/lib/visualizeChart.ts");
const chart = { view: "chart", title: "Build time", type: "bar", labels: ["Compile", "Bundle"], unit: "ms" };
const series = [{ name: "Before", values: [100, 120] }, { name: "After", values: [80, 110.5] }];

test("a short chart expands to a stable single series without mutating its source", () => {
  const values = [1, 2];
  const spec = readVisualizeChart({ ...chart, values });
  assert.deepEqual(spec, { ...chart, series: [{ name: "Build time", values: [1, 2] }] });
  values[0] = 4;
  assert.equal(spec.series[0].values[0], 1);
  assert.deepEqual(readVisualizeChart(JSON.parse(JSON.stringify(spec))), spec);
});

test("chart inputs require bounded, aligned, finite data with no additional instructions or host state", () => {
  const base = { ...chart, values: [1, 2] };
  const labels = Array.from({ length: 64 }, (_, i) => String(i));
  const groups = Array.from({ length: 6 }, (_, i) => ({ name: String(i), values: labels.map(() => 1e12) }));
  assert.ok(readVisualizeChart({ ...chart, labels, series: groups }));
  assert.equal(readVisualizeChart({ ...chart, labels, series: [...groups, { ...groups[0], name: "more" }] }), null);
  assert.equal(readVisualizeChart({ ...chart, series: [] }), null);
  assert.equal(readVisualizeChart({ ...chart, series: [series[0], { ...series[1], name: " Before " }] }), null);
  assert.equal(readVisualizeChart({ ...chart, series: [{ ...series[0], url: "file:///my-file" }] }), null);
  for (const invalid of [
    { labels: [...labels, "65"], values: Array(65).fill(0) }, { labels: [], values: [] },
    { title: " " }, { unit: "u".repeat(25) }, { labels: ["x\ny", "a"] }, { labels: [1, "a"] },
    { values: ["1", 2] }, { values: [1, null] }, { values: [1, Infinity] }, { values: [1, NaN] },
    { values: [1, -1e13] }, { values: [1] }, { values: Array(2) }, { series }, { type: "pie" },
    { state: { chartIndex: "0" } }, { view: "diagram" }, { onClick: "run()" },
  ]) assert.equal(readVisualizeChart({ ...base, ...invalid }), null);
});

test("quoting keeps the chart type and only the selected label and visible series", () => {
  const spec = readVisualizeChart({ ...chart, series });
  const state = { chartType: "line", chartIndex: "1", chartHidden: "0" };
  assert.deepEqual(chartSelection(spec, state), {
    type: "line", selected: 1, visible: [{ ...series[1], index: 1 }],
  });
  assert.equal(chartSummary(spec, state, "zh"), "Build time · 折线图 · 已选数据点 · ms\n项目\tAfter\nBundle\t110.5");
  const full = chartSummary(spec, {}, "en");
  assert.match(full, /Compile\t100\t80\nBundle\t120\t110.5/);
  assert.equal(chartSummary(spec, { chartType: "bad", chartIndex: "10", chartHidden: "0,1" }, "en"), full);
});

test("the chart scale keeps zero in range and stays finite with flat, mixed, and tiny data", () => {
  for (const values of [[0], [9, 9], [-5, -10], [-5, 12], [1e12, -1e12], [0.003, 0.00001], [Number.MIN_VALUE]]) {
    const { ticks, y } = chartScale(values);
    assert.ok(ticks.length >= 2 && ticks.length <= 7);
    assert.ok(ticks.includes(0));
    assert.equal(new Set(ticks).size, ticks.length);
    assert.ok(ticks.every((tick, i) => !i || tick < ticks[i - 1]));
    for (const value of values) assert.ok(Number.isFinite(y(value)) && y(value) >= 0 && y(value) <= 100);
  }
});

test("a requested JSON chart can be pinned and re-opened with the same quoted selection", () => {
  const { parseCanvasDocument } = load("src/lib/canvasAnswerMarkdown.ts");
  const { canvasAnswerMarkdown, pinCanvasAnswer } = load("src/lib/canvasAnswer.ts");
  const { createCanvasBoard } = load("src/lib/canvasBoard.ts");
  const source = ["```json", JSON.stringify({ ...chart, series }), "```"].join("\n");
  assert.equal(parseCanvasDocument(source, "en").markdown, source);
  const [answer] = parseCanvasDocument(source, "en", true).blocks;
  const state = { chartIndex: "0", chartType: "line", chartHidden: "1" };
  const origin = { sessionKey: "demo:42", turnId: "t", messageId: "m" };
  const [node] = pinCanvasAnswer(createCanvasBoard(), origin, { ...answer, state }).nodes;
  assert.deepEqual(node.visualizeState, state);
  const [restored] = parseCanvasDocument(node.markdown, "en").blocks;
  assert.deepEqual(restored.spec, answer.spec);
  assert.equal(canvasAnswerMarkdown({ ...restored, state: node.visualizeState }, undefined, "en"),
    "Build time · Line chart · Selected point · ms\nLabel\tBefore\nCompile\t100");
});
