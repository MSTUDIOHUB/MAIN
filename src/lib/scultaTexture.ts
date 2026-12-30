import { zlibSync } from "fflate";
import { wallViews, type HouseView } from "./canvasModelNodes";
import { viewTransform, type HouseProjection } from "./canvasModelViews";

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

// Worker-safe, RGB8 only. Emit pixel data, never camera EXIF, user filenames
// or an original image outside the calibrated region.
export function rgbPng(width: number, height: number, rgb: Uint8Array) {
  const stride = width * 3;
  const rows = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const row = (stride + 1) * y;
    rows[row] = 1; // Sub filter
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x;
      rows[row + x + 1] = rgb[i] - (x < 3 ? 0 : rgb[i - 3]);
    }
  }
  const data = zlibSync(rows, { level: 2 });
  const png = new Uint8Array(data.length + 57);
  const view = new DataView(png.buffer);
  png.set([137, 80, 78, 71, 13, 10, 26, 10]);
  let offset = 8;
  const chunk = (tag: string, bytes: Uint8Array) => {
    view.setUint32(offset, bytes.length);
    png.set(new TextEncoder().encode(tag), offset + 4);
    png.set(bytes, offset + 8);
    let crc = -1;
    const end = offset + 8 + bytes.length;
    for (let cursor = offset + 4; cursor < end; cursor++) crc = (crc >>> 8) ^ crcTable[(crc ^ png[cursor]) & 255];
    view.setUint32(end, ~crc);
    offset = end + 4;
  };
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, width);
  new DataView(header.buffer).setUint32(4, height);
  header.set([8, 2], 8);
  chunk("IHDR", header);
  chunk("IDAT", data);
  chunk("IEND", new Uint8Array());
  return png;
}

export interface Atlas {
  side: number;
  margin: number;
  rgb: Uint8Array;
  png: Uint8Array;
}

/** Each 2×2 cell has an extruded gutter for mipmaps. The central junction
 * stays neutral for the floor, door jambs and reverse side of the walls. */
function bake(projection: HouseProjection, roof: boolean): Atlas {
  const views: readonly HouseView[] = roof ? ["overhead"] : wallViews;
  const longest = Math.max(...views.map(view => {
    const p = projection.faces[view]?.pixels;
    return p ? Math.max(p.width, p.height) : 0;
  }));
  const tile = longest > 640 ? 1024 : longest > 300 ? 512 : 256;
  const side = roof ? tile : tile * 2;
  const pad = tile / 32;
  const rgb = new Uint8Array(side * side * 3);
  const base = [1, 3, 5].map(i => parseInt(projection.color.slice(i, i + 2), 16));
  for (let i = 0; i < rgb.length; i += 3) {
    rgb[i] = base[0]; rgb[i + 1] = base[1]; rgb[i + 2] = base[2];
  }
  for (const [cell, key] of views.entries()) {
    const face = projection.faces[key];
    if (!face) continue;
    const { width: w, height: h, data } = face.pixels;
    if (w < 1 || h < 1 || w > 1024 || h > 1024 || data.length !== w * h * 4) throw Error("SCULTA_IMAGE");
    const [a,b,c,d,e,f,g,k] = viewTransform(face.corners);
    const norm = (n: number) => Math.max(0, Math.min(1, (n - pad) / (tile - pad * 2 - 1)));
    const ox = (cell % 2) * tile, oy = (cell >> 1) * tile;
    for (let y = 0; y < tile; y++) {
      const v = norm(y);
      for (let x = 0; x < tile; x++) {
        if (!roof && Math.abs(x + ox - tile) < pad / 2 && Math.abs(y + oy - tile) < pad / 2) continue;
        const u = norm(x);
        const z = 1 + g * u + k * v;
        const sx = Math.min(w - 1, Math.max(0, ((a * u + b * v + c) / z) * w - .5));
        const sy = Math.min(h - 1, Math.max(0, ((d * u + e * v + f) / z) * h - .5));
        const xi = Math.floor(sx), yi = Math.floor(sy);
        const dx = xi < w - 1 ? 4 : 0, dy = yi < h - 1 ? w * 4 : 0;
        const fx = sx - xi, fy = sy - yi;
        const start = (yi * w + xi) * 4, out = ((y + oy) * side + ox + x) * 3;
        const sample = (i: number) => (data[i] * (1 - fx) + data[i + dx] * fx) * (1 - fy)
          + (data[i + dy] * (1 - fx) + data[i + dx + dy] * fx) * fy;
        const opacity = sample(start + 3) / 255;
        for (let channel = 0; channel < 3; channel++) {
          rgb[out + channel] = Math.round(opacity * sample(start + channel) + (1 - opacity) * base[channel]);
        }
      }
    }
  }
  return { side, margin: (pad + .5) / tile, rgb, png: rgbPng(side, side, rgb) };
}

export interface HouseTextures { walls: Atlas; roof?: Atlas }
export function bakeTextures(projection: HouseProjection): HouseTextures {
  return { walls: bake(projection, false), roof: projection.faces.overhead ? bake(projection, true) : undefined };
}
