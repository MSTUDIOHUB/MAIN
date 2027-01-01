import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const { mapParts, drawPart, damageIssue, MAX_PARTS } = createTsModuleLoader()("src/lib/canvasArtParts.ts");

function figure() {
  const width = 8, height = 6;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 1; y <= 4; y++) {
    for (let x = 1; x <= 6; x++) data.set([x, y, x + y, x === 1 ? 128 : 255], (y * width + x) * 4);
  }
  return { width, height, data };
}
function box(name, x0, x1) {
  return { name, points: [{ x: x0, y: 0 }, { x: x1, y: 0 }, { x: x1, y: 6 }, { x: x0, y: 6 }] };
}

test("touching parts and the remaining body recombine exactly, including partial alpha", () => {
  const src = figure();
  const map = mapParts(src, [box("Arm", 0, 3), box("Belt", 3, 5)]);
  assert.equal(map.issue, undefined);
  assert.deepEqual(map.counts, [8, 8, 8]);
  const combined = new Uint8ClampedArray(src.data.length);
  const frame = combined.slice();
  for (const layer of [0, 1, 2]) {
    drawPart(src.data, map, layer, frame);
    for (let i = 0; i < frame.length; i++) {
      const x = (i >> 2) % src.width;
      assert.equal(frame[i], (x < 3 ? 1 : x < 5 ? 2 : 0) === layer ? src.data[i] : 0);
      combined[i] += frame[i];
    }
  }
  assert.deepEqual(combined, src.data);
});

test("concave selections clip at the frame and work in either winding order", () => {
  const points = [[-3, -3], [4, -3], [4, 2], [2, 2], [2, 9], [-3, 9]].map(([x, y]) => ({ x, y }));
  const part = { name: "L", points };
  const map = mapParts(figure(), [part]);
  assert.equal(map.issue, undefined);
  assert.deepEqual(map.counts, [18, 6]);
  assert.deepEqual(mapParts(figure(), [{ ...part, points: [...points].reverse() }]), map);
});

test("invalid regions identify the offending part and refuse ambiguous exports", () => {
  const src = figure();
  const a = box("Arm", 0, 3);
  for (const [parts, code, index] of [
    [[box(" ", 0, 3)], "name", 0],
    [[box("a/b", 0, 3)], "name", 0],
    [[a, box(" arm ", 3, 5)], "duplicate", 1],
    [[{ ...a, points: a.points.slice(0, 2) }], "points", 0],
    [[box("Empty", 0, 1)], "empty", 0],
    [[a, box("Overlaps", 2, 5)], "overlap", 1],
    [[box("All", 0, 8)], "body", -1],
  ]) assert.deepEqual(mapParts(src, parts).issue, { code, index });
  assert.throws(() => mapParts(src, Array(MAX_PARTS + 1).fill(a)), RangeError);
  src.data.fill(0);
  assert.equal(mapParts(src, [a]).issue.code, "transparent");
  src.data.fill(255);
  assert.equal(mapParts(src, [a]).issue.code, "opaque");
});

test("an aligned damage painting can only change pixels inside the chosen mask", () => {
  const src = figure();
  const map = mapParts(src, [box("Arm", 0, 3)]);
  const expected = src.data.slice();
  expected.fill(0, 9 * 4, 10 * 4);
  const painted = expected.slice();
  painted.set([240, 5, 4, 255], 13 * 4);
  assert.equal(damageIssue(src.data, map, 1, painted), undefined);
  const frame = painted.slice();
  drawPart(src.data, map, 1, frame, painted);
  assert.deepEqual(frame, expected);
  assert.deepEqual(src.data, figure().data);
  assert.equal(damageIssue(src.data, map, 1, painted.slice(4)), "size");
  assert.equal(damageIssue(src.data, map, 1, src.data), "unchanged");
  assert.equal(damageIssue(src.data, map, 1, painted.fill(0)), "misaligned");
  const wide = mapParts(src, [box("Large", 0, 6)]);
  drawPart(src.data, wide, 0, frame);
  assert.equal(damageIssue(src.data, wide, 1, frame), "large");
});
