import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { isArtInput, imageRequestError, fileStem, uniqueImageTitle, needsProcessing } = load("src/lib/canvasArtwork.ts");
const { DEFAULT_PIXEL_OPTIONS } = load("src/lib/canvasPixelArt.ts");

test("Canvas validates image jobs without requiring a chat provider or a fixed model", () => {
  const request = { modelPath: "/offline/selected", prompt: "ink", width: 256, height: 1536, seed: 0, steps: null };
  const error = patch => imageRequestError({ ...request, ...patch }, false);
  assert.equal(error({}), undefined);
  assert.equal(error({ steps: 1, seed: 0xffffffff }), undefined);
  assert.match(error({ modelPath: "" }), /model/);
  assert.match(error({ prompt: " " }), /Describe/);
  for (const width of [0, 272.5, 270, 1552]) assert.match(error({ width }), /multiples/);
  for (const seed of [-1, 1.5, 2 ** 32]) assert.match(error({ seed }), /Seed/);
  const ref = { sourceDataUrl: "data:image/png;base64,...", strength: 0.05 };
  assert.match(error({ strength: 0.4 }), /image/);
  assert.match(error({ ...ref, steps: 1 }), /2 to 60/);
  assert.match(error({ ...ref, strength: 0 }), /strength/);
  assert.equal(error({ ...ref, steps: 2 }), undefined);
  assert.equal(error({ ...ref, strength: 1, steps: 60 }), undefined);
});

test("default output bypasses all pixel transformations and matting can be used independently", () => {
  assert.equal(needsProcessing(DEFAULT_PIXEL_OPTIONS), false);
  assert.equal(needsProcessing({ ...DEFAULT_PIXEL_OPTIONS, colors: 4, height: 12, outline: true }), false);
  for (const patch of [{ trim: true }, { key: "auto" }, { pixel: true }]) {
    assert.equal(needsProcessing({ ...DEFAULT_PIXEL_OPTIONS, ...patch }), true);
  }
});

test("image library filters source types and keeps copies distinct without passing paths to export", () => {
  assert.equal(isArtInput({ kind: "asset", assetKind: "image" }), true);
  assert.equal(isArtInput({ kind: "file", path: "art/forest.JPG" }), true);
  assert.equal(isArtInput({ kind: "file", path: "art/forest.png.md" }), false);
  assert.equal(isArtInput({ kind: "asset", assetKind: "text" }), false);
  assert.equal(fileStem("A/B: C.png"), "A-B- C");
  assert.equal(uniqueImageTitle("Tree.png", [{ title: "tree.jpeg" }, { title: "Tree 2" }]), "Tree 3");
});
