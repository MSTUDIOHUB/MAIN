import test from "node:test";
import assert from "node:assert/strict";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const { sheetGrid, frameCell, frameAt, MAX_SHEET_FRAMES } = createTsModuleLoader()("src/lib/canvasSpriteSheet.ts");

test("a rectangular animation sheet uses row-major, equal frame bounds", () => {
  const grid = sheetGrid(180, 64, 3, 2);
  assert.equal(grid.count, 6);
  assert.deepEqual(Array.from({ length: grid.count }, (_, i) => frameCell(grid, i)), [
    { x: 0, y: 0, width: 60, height: 32 }, { x: 60, y: 0, width: 60, height: 32 },
    { x: 120, y: 0, width: 60, height: 32 }, { x: 0, y: 32, width: 60, height: 32 },
    { x: 60, y: 32, width: 60, height: 32 }, { x: 120, y: 32, width: 60, height: 32 },
  ]);
  for (const i of [-1, 1.5, NaN, grid.count]) assert.throws(() => frameCell(grid, i), RangeError);
});

test("invalid sizes and uneven grids refuse to silently discard pixels", () => {
  for (const n of [-1, 0, NaN, Infinity, 1.2]) {
    assert.equal(sheetGrid(128, 128, n, 1), "grid");
    assert.equal(sheetGrid(128, 128, 1, n), "grid");
  }
  assert.equal(sheetGrid(127, 64, 2, 1), "uneven");
  assert.equal(sheetGrid(128, 63, 2, 2), "uneven");
  assert.equal(sheetGrid(128, 64, 1, MAX_SHEET_FRAMES + 1), "limit");
  assert.equal(sheetGrid(4096, 4096, MAX_SHEET_FRAMES, 1).count, MAX_SHEET_FRAMES);
  assert.equal(sheetGrid(4096, 4097, 1, 1), "size");
  assert.equal(sheetGrid(8193, 12, 1, 1), "size");
});

test("playback resumes at the selected cell and skips missed display ticks", () => {
  assert.equal(frameAt(4, 0, 8, 6), 4);
  assert.equal(frameAt(4, 124, 8, 6), 4);
  assert.equal(frameAt(4, 125, 8, 6), 5);
  assert.equal(frameAt(4, 250, 8, 6), 0);
  assert.equal(frameAt(4, 1000, 12, 6), 4);
  assert.equal(frameAt(1, 1500, 6, 7), 3);
});
