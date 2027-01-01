import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const { processPixelArt, renderPixelArt, DEFAULT_PIXEL_OPTIONS } = createTsModuleLoader()("src/lib/canvasPixelArt.ts");
const processImage = (input, options) => processPixelArt(input, { ...DEFAULT_PIXEL_OPTIONS, ...options });
const clear = [0, 0, 0, 0];
const red = [210, 10, 0, 255];

function raster(width, height, get) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(get(x, y), 4 * (y * width + x));
  }
  return { width, height, data };
}

function at({ width, data }, x, y) {
  const offset = (y * width + x) * 4;
  return Array.from(data.subarray(offset, offset + 4));
}

function visibleColors(image) {
  const colors = new Set();
  for (let i = 0; i < image.data.length; i += 4) {
    const [r, g, b, a] = image.data.subarray(i, i + 4);
    assert.ok(a === 0 || a === 255);
    if (a) colors.add((r << 16) | (g << 8) | b);
  }
  return colors.size;
}

test("original mode keeps native alpha, resolution and colour independently of grid controls", () => {
  const source = raster(19, 17, (x, y) => [x, y, x + y, x * 13]);
  const expected = structuredClone(source);
  const result = processImage(source, { key: "auto", height: 9, colors: 2, outline: true, dither: true });
  assert.deepEqual(result, expected);
  assert.notEqual(source.data, result.data);
  processImage(source, { pixel: true, height: 9, colors: 2, dither: true });
  assert.deepEqual(source, expected);
});

test("auto-key ignores ambiguous scenery, and custom key at zero tolerance uses the exact user colour", () => {
  const source = raster(16, 16, (x, y) => [x * 16, y * 16, 80, 255]);
  assert.deepEqual(processImage(source, { key: "auto" }), source);
  const result = processImage(source, { key: "custom", keyColor: "#104050", tolerance: 0 });
  assert.deepEqual(at(result, 1, 4), clear);
  assert.deepEqual(at(result, 2, 4), at(source, 2, 4));
});

test("edge key works on different chroma backgrounds, including holes and detached dark shadows", () => {
  for (const key of [[255, 0, 255, 255], [0, 255, 0, 255], [0, 120, 255, 255]]) {
    const shadow = [...key.slice(0, 3).map(c => Math.round(c / 2)), 255];
    const source = raster(24, 24, (x, y) => {
      if (y === 21 && x >= 8 && x <= 18) return shadow;
      if (x === 13 && y === 12) return key;
      return x >= 5 && x < 20 && y >= 4 && y < 18 ? red : key;
    });
    const keyed = processImage(source, { key: "auto", trim: true });
    assert.deepEqual([keyed.width, keyed.height], [15, 14]);
    assert.deepEqual(at(keyed, 8, 8), clear);
    assert.deepEqual(at(keyed, 5, 5), red);
    const keep = processImage(source, { key: "auto", cleanIslands: false });
    assert.ok(at(keep, 12, 21)[3] > 0);
  }
});

test("soft screen edges shed spill, while fully transparent texels cannot contaminate downscaling", () => {
  const source = raster(12, 12, (x, y) => {
    const distance = Math.min(x, y, 11 - x, 11 - y);
    if (distance < 3) return [255, 0, 255, 255];
    return distance === 3 ? [127, 0, 127, 255] : [0, 0, 0, 255];
  });
  const keyed = processImage(source, { key: "auto" });
  assert.deepEqual(at(keyed, 3, 6), [0, 0, 0, 128]);
  const partial = raster(2, 2, x => x ? [0, 255, 255, 0] : red);
  assert.deepEqual(at(processImage(partial, { pixel: true, height: 1 }), 0, 0), red);
});

test("the largest shape and diagonally attached details survive isolated fragment cleanup", () => {
  const shadow = [120, 0, 120, 255];
  const source = raster(40, 20, (x, y) => {
    if (x >= 2 && x < 11 && y >= 2 && y < 11) return shadow;
    if (x >= 15 && x < 22 && y >= 2 && y < 10) return red;
    if (x >= 26 && x < 33 && y >= 11 && y < 19) return red;
    if (x === 22 && y === 10) return shadow;
    if (x === 35 && y === 7) return shadow;
    return [255, 0, 255, 255];
  });
  const result = processImage(source, { key: "auto" });
  assert.deepEqual(at(result, 6, 6), shadow);
  assert.ok(at(result, 22, 10)[3] > 0);
  assert.deepEqual(at(result, 35, 7), clear);
});

test("a declared key calibrates only to a matching flat border and keeps native interior alpha", () => {
  for (const [keyColor, screen] of [
    ["#ff00ff", [227, 41, 207, 255]],
    ["#00ffff", [42, 218, 211, 255]],
  ]) {
    const source = raster(32, 32, (x, y) => x >= 6 && x < 24 && y >= 6 && y < 24 ? red : screen);
    const result = processImage(source, { key: "custom", keyColor });
    assert.deepEqual(result, processImage(source, { key: "auto" }));
    assert.deepEqual(at(result, 0, 0), clear);
    assert.deepEqual(at(result, 18, 18), red);
    assert.deepEqual(processImage(source, { key: "custom", keyColor, tolerance: 0 }), source);
    source.data[(16 * 32 + 16) * 4 + 3] = 123;
    assert.deepEqual(processImage(source, { key: "auto" }), source);
  }
});

test("a near-key interior accent survives next to a true hole", () => {
  const screen = [0, 255, 0, 255], accent = [8, 215, 12, 255];
  const source = raster(24, 24, (x, y) => {
    if (x < 3 || x >= 21 || y < 3 || y >= 21 || (x === 10 && y === 12)) return screen;
    if (x >= 12 && x <= 15 && y >= 10 && y <= 14) return accent;
    return red;
  });
  const result = processImage(source, { key: "auto" });
  assert.deepEqual(at(result, 10, 12), clear);
  assert.deepEqual(at(result, 12, 12), accent);
});

test("foreground estimation recovers partial coverage and colour of a fine anti-aliased line", () => {
  const ink = [20, 165, 87, 255];
  for (const screen of [[255, 0, 255, 255], [255, 255, 255, 255]]) {
    for (const alpha of [0.08, 0.36, 0.78]) {
      const edge = ink.map((v, c) => Math.round(v * alpha + screen[c] * (1 - alpha)));
      const source = raster(18, 18, (x, y) => {
        if (y < 3 || y >= 15) return screen;
        if (x === 9) return ink;
        return Math.abs(x - 9) === 1 ? edge : screen;
      });
      const result = processImage(source, { key: "auto" });
      const rgba = at(result, 8, 10);
      assert.deepEqual(rgba.slice(0, 3), ink.slice(0, 3));
      assert.ok(Math.abs(rgba[3] - alpha * 255) <= 1);
      assert.deepEqual(at(result, 9, 10), ink);
    }
  }
});

test("detail integrates source coverage, retro samples the centre, and both preserve target height", () => {
  const source = raster(3, 3, x => x === 1 ? [0, 0, 240, 255] : red);
  const options = { pixel: true, height: 1, colors: 0 };
  assert.deepEqual(at(processImage(source, options), 0, 0), [140, 7, 80, 255]);
  assert.deepEqual(at(processImage(source, { ...options, style: "retro" }), 0, 0), [0, 0, 240, 255]);
  const outlined = processImage(source, { pixel: true, height: 9, colors: 2, outline: true });
  assert.deepEqual([outlined.width, outlined.height], [9, 9]);
  assert.equal(visibleColors(outlined), 2);
  assert.deepEqual(at(outlined, 0, 0), clear);
  assert.equal(at(outlined, 0, 4)[3], 255);
  assert.notDeepEqual(at(outlined, 0, 4), at(outlined, 1, 4));
});

test("palette limits, transparent gutters and reproducibility hold with or without error diffusion", () => {
  const source = raster(64, 48, (x, y) => x === 31 ? clear : [x * 4, y * 5, (x + y) * 2, 255]);
  const grid = { pixel: true, height: 48, colors: 8 };
  const plain = processImage(source, grid);
  const dithered = processImage(source, { ...grid, dither: true });
  assert.equal(visibleColors(plain), 8);
  assert.equal(visibleColors(dithered), 8);
  assert.notDeepEqual(plain, dithered);
  assert.deepEqual(processImage(source, { ...grid, dither: true }), dithered);
  for (let y = 0; y < 48; y++) assert.deepEqual(at(dithered, 31, y), clear);
  assert.deepEqual(processImage(source, { ...grid, colors: 0 }), source);
});

test("non-integer enlargement preserves the existing grid palette and native transparency", () => {
  const source = raster(3, 3, (x, y) => x === y ? clear : x === 1 ? red : [0, 255, 0, 255]);
  const enlarged = processImage(source, { pixel: true, height: 8, colors: 0 });
  assert.equal(visibleColors(enlarged), 2);
  assert.deepEqual(at(enlarged, 0, 0), clear);
  assert.deepEqual(at(enlarged, 4, 0), red);
});

test("invalid inputs and extreme post-crop aspect ratios are refused before grid allocation", () => {
  const source = raster(32, 8, (_, y) => y ? clear : red);
  for (const option of [{ colors: 1 }, { colors: 300 }, { height: NaN }, { height: 0 },
    { tolerance: 120 }, { key: "custom", keyColor: "red" }, { trim: true, height: 1024 }]) {
    assert.throws(() => processImage(source, { pixel: true, ...option }), RangeError);
  }
  assert.throws(() => processImage({ ...source, height: 9 }, {}), RangeError);
});

test("optional spill cleanup removes attached chroma shadows without crossing the silhouette", () => {
  const screen = [230, 16, 209, 255], shadow = [145, 5, 137, 255];
  const source = raster(32, 24, (x, y) => {
    if (x >= 12 && x <= 16 && y >= 9 && y <= 13) return shadow;
    if (x >= 8 && x <= 23 && y >= 4 && y < 18) return red;
    if (x >= 7 && x <= 27 && y >= 18 && y <= 20) return shadow;
    return screen;
  });
  const keep = processImage(source, { key: "auto" });
  const remove = processImage(source, { key: "auto", removeShadows: true });
  assert.ok(at(keep, 15, 19)[3] > 0);
  assert.deepEqual(at(remove, 15, 19), clear);
  assert.deepEqual(at(remove, 14, 11), shadow);
  assert.deepEqual(at(remove, 15, 17), red);
});

test("shadow cleanup respects exact-key mode and existing alpha", () => {
  const source = raster(20, 20, (x, y) => x < 8 ? [128, 0, 128, 200] : y < 10 ? [255, 0, 255, 255] : clear);
  const result = processImage(source, { key: "custom", keyColor: "#ff00ff", tolerance: 0, removeShadows: true, cleanIslands: false });
  assert.deepEqual(at(result, 6, 5), [128, 0, 128, 200]);
  assert.deepEqual(at(result, 16, 2), clear);
  assert.deepEqual(at(result, 16, 16), clear);
});

test("transparent corners from an outline cannot count as a successful key", () => {
  const scene = raster(32, 32, (x, y) => [x * 8, y * 8, 100, 255]);
  const options = { ...DEFAULT_PIXEL_OPTIONS, key: "auto", pixel: true, height: 16, outline: true };
  const { image, missingMatte } = renderPixelArt(scene, options);
  assert.deepEqual(at(image, 0, 0), clear);
  assert.equal(missingMatte, true);
  const sprite = raster(32, 32, (x, y) => x > 6 && x < 24 && y > 6 && y < 24 ? red : [0, 245, 15, 255]);
  assert.equal(renderPixelArt(sprite, options).missingMatte, false);
});
