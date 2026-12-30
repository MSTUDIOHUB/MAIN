import type { ScultaEngine } from "sculta-3d/edge";
import type { HouseProjection } from "./canvasModelViews";
import { gameScene } from "./scultaScene";
import { bakeTextures } from "./scultaTexture";
import { renderHouse } from "./scultaRaster";
import { unityModel } from "./scultaUnity";

export const modelFormats = ["glb", "unitypackage", "godot", "dae", "stl", "3mf", "step", "obj", "png", "sculta"] as const;
export type ModelFormat = typeof modelFormats[number];
export interface ModelRequest {
  code: string;
  projection?: HouseProjection;
  format: ModelFormat | "thumbnail";
}
export interface ModelResult {
  bytes: Uint8Array<ArrayBuffer>;
  size: [number, number, number];
  volume: number;
  triangles: number;
  components: number;
  parts: number;
  warnings: string[];
}
export type ModelResponse = { result: ModelResult } | { error: string };

/** Each request owns its variables, history, unit and exact export target. */
export function buildScultaModel(engine: ScultaEngine, { code, format, projection }: ModelRequest, bake = bakeTextures): ModelResult {
  const session = engine.createSession();
  try {
    const observation = session.eval(code, { strict: true });
    const scene = !observation.parts.result;
    const parts = Object.values(observation.parts);
    if (!observation.ok || observation.boolean_approximate !== false || !parts.length ||
      parts.some(shape => !shape.watertight || shape.non_manifold_edges || shape.boundary_edges ||
        !shape.tris || !Number.isFinite(shape.volume) || shape.volume <= 0 ||
        !shape.size.every(n => Number.isFinite(n) && n > 0))) throw new Error("SCULTA_INVALID_SOLID");
    const low = [0, 1, 2].map(i => Math.min(...parts.map(p => p.bbox_min[i])));
    const size = low.map((n, i) => Math.max(...parts.map(p => p.bbox_max[i])) - n) as ModelResult["size"];
    let bytes: Uint8Array;
    if (format === "sculta") bytes = new TextEncoder().encode(code);
    else if (format === "godot" || (projection && ["png", "thumbnail", "glb", "unitypackage"].includes(format))) {
      const glb = scene ? session.exportSceneBytes("glb") : session.exportBytes("glb", { part: "result" });
      const maps = projection && bake(projection);
      const model = gameScene(glb, maps, format === "godot", low[2] / 1000);
      if (format === "unitypackage") bytes = unityModel(model, low[2] / 1000, true);
      else if (maps && (format === "thumbnail" || format === "png")) {
        bytes = renderHouse(model, maps, format === "png" ? 1200 : 400);
      } else bytes = model;
    } else if (format === "thumbnail" || format === "png") {
      bytes = session.exportViewPngBytes({
        ...(scene ? { scene: true } : { part: "result" }),
        view: "iso", size: format === "png" ? 1200 : 400, transparent: true, labels: false,
      });
    } else if (format === "dae" || format === "unitypackage") {
      // Assemblies already have per-part UVs. UV generation on individual
      // solids is reserved for game export, off the interactive preview path.
      if (!scene) session.eval("result = result | unwrap(angle=45,margin=0.01)", { strict: true });
      const glb = scene ? session.exportSceneBytes("glb") : session.exportBytes("glb", { part: "result" });
      bytes = unityModel(glb, low[2] / 1000, format === "unitypackage");
    } else bytes = scene ? session.exportSceneBytes(format) : session.exportBytes(format, { part: "result" });
    if (!bytes.length || bytes.byteLength > 64 * 1024 * 1024) throw new Error("SCULTA_EXPORT_SIZE");
    // The JS binding returns an owned copy. Never transfer WebAssembly.Memory.
    return {
      bytes: bytes as Uint8Array<ArrayBuffer>, size,
      volume: parts.reduce((sum, p) => sum + p.volume, 0),
      triangles: parts.reduce((sum, p) => sum + p.tris, 0),
      components: parts.reduce((sum, p) => sum + p.components, 0),
      parts: parts.length, warnings: observation.warnings,
    };
  } finally {
    session.free();
  }
}
