import { loadSculta } from "sculta-3d/edge";
import wasmUrl from "sculta-3d/wasm?url";
import { buildScultaModel, type ModelRequest } from "../../../lib/scultaEngine";

import { bakeTextures, type HouseTextures } from "../../../lib/scultaTexture";

// Calibration and image revisions are stable while editing dimensions. Only
// retain one atlas per worker and never store it on the persisted board.
let cached: { key: string; maps: HouseTextures } | undefined;
const bake: typeof bakeTextures = projection => {
  if (cached?.key !== projection.key) cached = { key: projection.key, maps: bakeTextures(projection) };
  return cached.maps;
};

let engine: ReturnType<typeof loadSculta> | undefined;
self.onmessage = async ({ data }: MessageEvent<ModelRequest>) => {
  try {
    engine ??= loadSculta(wasmUrl).catch(() => { engine = undefined; throw new Error("SCULTA_WORKER"); });
    const result = buildScultaModel(await engine, data, bake);
    self.postMessage({ result }, { transfer: [result.bytes.buffer] });
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) engine = undefined;
    self.postMessage({ error: String(error instanceof Error ? error.message : error).slice(0, 800) });
  }
};
