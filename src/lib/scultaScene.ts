import type { HouseTextures } from "./scultaTexture";

// Sculta's generated GLB layout. No third-party files enter this parser.
export interface Primitive {
  attributes: { POSITION: number; NORMAL: number; TANGENT?: number; TEXCOORD_0?: number };
  indices: number;
  material?: number;
}
export interface SceneData {
  nodes: { name: string; mesh: number; translation?: unknown; matrix?: unknown; rotation?: unknown; scale?: unknown }[];
  meshes: { name?: string; primitives: Primitive[] }[];
  materials?: { name: string; pbrMetallicRoughness: { baseColorFactor: number[]; metallicFactor: number; roughnessFactor: number; baseColorTexture?: { index: number } } }[];
  accessors: { count: number; min?: number[]; max?: number[]; componentType: number; type: string; bufferView: number; byteOffset?: number }[];
  buffers: { byteLength: number }[];
  images?: { name: string; bufferView: number; mimeType: string }[];
  textures?: { source: number; sampler: number }[];
  samplers?: { wrapS: number; wrapT: number; magFilter: number; minFilter: number }[];
  bufferViews: { buffer?: number; byteOffset?: number; byteLength: number; byteStride?: number }[];
}

export function readScene(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint32(12, true);
  const gltf: SceneData = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + length)));
  const binary = 28 + length;
  let remaining = 2_000_000;
  function array(id: number, width: number) {
    const accessor = gltf.accessors[id];
    const buffer = gltf.bufferViews[accessor.bufferView];
    const start = bytes.byteOffset + binary + (buffer.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const size = accessor.count * width;
    remaining -= size;
    if (remaining < 0) throw new Error("SCULTA_EXPORT_SIZE");
    if (buffer.byteStride || (width === 1 ? accessor.type !== "SCALAR" : accessor.type !== "VEC" + width)) throw new Error("SCULTA_LAYOUT");
    switch (accessor.componentType) {
      case 5121: return new Uint8Array(bytes.buffer, start, size);
      case 5123: return new Uint16Array(bytes.buffer, start, size);
      case 5125: return new Uint32Array(bytes.buffer, start, size);
      case 5126: return new Float32Array(bytes.buffer, start, size);
      default: throw new Error("SCULTA_LAYOUT");
    }
  }
  function image(index: number) {
    const ref = gltf.images?.[gltf.textures?.[index]?.source ?? -1];
    if (!ref || ref.mimeType !== "image/png") throw new Error("SCULTA_LAYOUT");
    const v = gltf.bufferViews[ref.bufferView];
    const start = binary + (v.byteOffset ?? 0);
    return bytes.subarray(start, start + v.byteLength);
  }
  return { gltf, binary, array, image };
}

const align = (n: number) => (n + 3) & ~3;

/** Same metres / Y-up mesh in the viewport and both engine exports. The
 * camera looks at the front from +Z, and at the right side from +X. */
export function gameScene(input: Uint8Array, textures?: HouseTextures, godot = false, minY = 0) {
  if (!textures && !godot) return input;
  const raw = input.slice();
  const { gltf, binary, array } = readScene(raw);
  const data = [raw.subarray(binary, binary + gltf.buffers[0].byteLength)];
  let size = align(data[0].length);
  const shifted = new Set<number>();
  let mapped = false;
  for (const node of gltf.nodes) {
    const mesh = gltf.meshes[node.mesh];
    const walls = node.name === "Walls";
    const atlas = walls ? textures?.walls : node.name === "Roof" ? textures?.roof : undefined;
    if (godot) {
      // Godot editor's native naming convention requests a concave static
      // collision matching each mesh, including cuts and open doorways.
      node.name = (node.name || "Model") + "-col";
    }
    if (!atlas && (!godot || !minY)) continue;
    for (const primitive of mesh.primitives) {
      const attr = primitive.attributes;
      const position = array(attr.POSITION, 3);
      const bounds = gltf.accessors[attr.POSITION];
      if (godot && minY && !shifted.has(attr.POSITION)) {
        for (let i = 1; i < position.length; i += 3) position[i] -= minY;
        if (bounds.min) bounds.min[1] -= minY;
        if (bounds.max) bounds.max[1] -= minY;
        shifted.add(attr.POSITION);
      }
      if (!atlas) continue;
      if (!bounds.max || !bounds.min || attr.TEXCOORD_0 === undefined) throw new Error("SCULTA_LAYOUT");
      const normal = array(attr.NORMAL, 3), uv = array(attr.TEXCOORD_0, 2);
      const [x, top, z] = bounds.max;
      const bottom = bounds.min[1];
      // Sculta splits hard normals and UV seams. The wall's inner and outer
      // corners have different positions; inner surfaces use neutral paint.
      for (let i = 0, j = 0; i < position.length; i += 3, j += 2) {
        const px = position[i], py = position[i + 1], pz = position[i + 2];
        const u = .5 + px / (2 * x), v = .5 + pz / (2 * z);
        const inset = (t: number) => atlas.margin + (1 - 2 * atlas.margin) * Math.min(1, Math.max(0, t));
        if (!walls) {
          uv[j] = inset(u); uv[j + 1] = inset(v);
          continue;
        }
        const cell = Math.abs(pz - z) < 1e-5 && normal[i + 2] > .9 ? 0
          : Math.abs(px - x) < 1e-5 && normal[i] > .9 ? 1
          : Math.abs(pz + z) < 1e-5 && normal[i + 2] < -.9 ? 2
          : Math.abs(px + x) < 1e-5 && normal[i] < -.9 ? 3 : -1;
        uv[j] = cell < 0 ? .5 : ((cell % 2) + inset([u, 1 - v, 1 - u, v][cell])) / 2;
        uv[j + 1] = cell < 0 ? .5 : ((cell >> 1) + inset((top - py) / (top - bottom))) / 2;
      }
      // Procedural tangents refer to the old UV chart.
      delete attr.TANGENT;
      const material = gltf.materials?.[primitive.material ?? -1];
      if (!material) throw new Error("SCULTA_LAYOUT");
      const view = gltf.bufferViews.push({ buffer: 0, byteOffset: size, byteLength: atlas.png.length }) - 1;
      data.push(atlas.png);
      size += align(atlas.png.length);
      const source = (gltf.images ??= []).push({ name: walls ? "Elevations" : "RoofPlan", bufferView: view, mimeType: "image/png" }) - 1;
      gltf.samplers ??= [{ wrapS: 33071, wrapT: 33071, magFilter: 9729, minFilter: 9987 }];
      const index = (gltf.textures ??= []).push({ source, sampler: 0 }) - 1;
      const surface = material.pbrMetallicRoughness;
      surface.baseColorFactor = [1, 1, 1, 1];
      surface.baseColorTexture = { index };
      if (walls) mapped = true;
    }
  }
  if (textures && !mapped) throw Error("SCULTA_LAYOUT");
  gltf.buffers[0].byteLength = size;
  const json = new TextEncoder().encode(JSON.stringify(gltf));
  const header = 20 + align(json.length);
  const out = new Uint8Array(header + 8 + size);
  out.set(raw.subarray(0, 20));
  const writer = new DataView(out.buffer);
  writer.setUint32(8, out.length, true);
  writer.setUint32(12, header - 20, true);
  out.set(json, 20);
  out.fill(32, 20 + json.length, header);
  writer.setUint32(header, size, true);
  writer.setUint32(header + 4, 0x004e4942, true);
  let cursor = header + 8;
  for (const buffer of data) {
    out.set(buffer, cursor);
    cursor += align(buffer.length);
  }
  return out;
}
