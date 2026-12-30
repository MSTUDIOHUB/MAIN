import { readScene } from "./scultaScene";
import { rgbPng, type HouseTextures } from "./scultaTexture";

// The native isometric renderer has no atlas input. Reuse the exported GLB's
// triangles and UVs for thumbnails, PNG and devices without a WebGL context.
export function renderHouse(bytes: Uint8Array, textures: HouseTextures, size: number) {
  const { gltf, array } = readScene(bytes);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const parts = gltf.nodes.flatMap(node => gltf.meshes[node.mesh].primitives.map(primitive => {
    const { POSITION, NORMAL, TEXCOORD_0 } = primitive.attributes;
    const p = array(POSITION, 3), normal = array(NORMAL, 3);
    const points = Array.from({ length: p.length / 3 }, (_, j) => {
      const i = j * 3;
      const d = .6 * p[i] + .8 * p[i + 2];
      const x = .8 * p[i] - .6 * p[i + 2], y = .4 * d - Math.sqrt(.84) * p[i + 1];
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      return { x, y, depth: Math.sqrt(.84) * d + .4 * p[i + 1] };
    });
    const atlas = node.name === "Walls" ? textures.walls : node.name === "Roof" ? textures.roof : undefined;
    const uv = atlas && TEXCOORD_0 !== undefined ? array(TEXCOORD_0, 2) : undefined;
    const material = gltf.materials?.[primitive.material ?? -1];
    const rgb = (material?.pbrMetallicRoughness.baseColorFactor ?? [.5, .5, .5]).map(n => 255 * Math.pow(n, 1 / 2.2));
    return { points, normal, uv, atlas, rgb, indices: array(primitive.indices, 1) };
  }));
  const scale = size * .89 / Math.max(x1 - x0, y1 - y0);
  const image = new Uint8Array(size * size * 3).fill(245);
  const depth = new Float32Array(size * size).fill(-Infinity);
  for (const { points, normal, uv, atlas, rgb, indices } of parts) {
    for (const p of points) {
      p.x = size / 2 + scale * (p.x - (x0 + x1) / 2);
      p.y = size / 2 + scale * (p.y - (y0 + y1) / 2);
    }
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2];
      const A = points[a], B = points[b], C = points[c];
      const det = (B.y - C.y) * (A.x - C.x) + (C.x - B.x) * (A.y - C.y);
      if (Math.abs(det) < 1e-7) continue;
      const shade = .76 + .26 * Math.max(-.9, .02 * normal[a * 3] + .73 * normal[a * 3 + 1] + .68 * normal[a * 3 + 2]);
      const stopY = Math.max(A.y, B.y, C.y), stopX = Math.max(A.x, B.x, C.x);
      const startX = Math.ceil(Math.min(A.x, B.x, C.x));
      for (let y = Math.ceil(Math.min(A.y, B.y, C.y)); y <= stopY; y++) {
        for (let x = startX; x <= stopX; x++) {
          const u = ((B.y - C.y) * (x - C.x) + (C.x - B.x) * (y - C.y)) / det;
          const v = ((C.y - A.y) * (x - C.x) + (A.x - C.x) * (y - C.y)) / det;
          const w = 1 - u - v;
          if (u < -1e-6 || v < -1e-6 || w < -1e-6) continue;
          const target = y * size + x;
          const d = A.depth * u + B.depth * v + C.depth * w;
          if (depth[target] > d) continue;
          depth[target] = d;
          let color: Uint8Array | number[] = rgb, offset = 0;
          if (uv && atlas) {
            const at = (k: number) => Math.floor(atlas.side * (u * uv[2*a+k] + v * uv[2*b+k] + w * uv[2*c+k]));
            offset = (at(1) * atlas.side + at(0)) * 3;
            color = atlas.rgb;
          }
          for (let k = 0; k < 3; k++) image[target * 3 + k] = Math.min(255, Math.round(color[offset + k] * shade));
        }
      }
    }
  }
  return rgbPng(size, size, image);
}
