import { finish } from "./canvasModelHouse";

/** Downsampled RGBA, resident only while a connected asset is in the open
 * canvas. The board stores the image reference and numeric controls. */
export type TraceImage = { width: number; height: number; data: Uint8ClampedArray;
  /** Only connected house inputs need a larger, metadata-free raster. */
  photo?: { width: number; height: number; data: Uint8ClampedArray; revision: number };
};
export type TraceImages = ReadonlyMap<string, TraceImage | string>;
export const traceResolution = 160;
type Point = [number, number];

function mask({ width: w, height: h, data }: TraceImage, threshold: number, mode: number) {
  let background = 0, transparent = 0, border = 0;
  const pixels = new Uint8Array(w * h);
  for (let i = 0; i < pixels.length; i++) {
    const k = 4 * i;
    pixels[i] = Math.round(.299 * data[k] + .587 * data[k + 1] + .114 * data[k + 2]);
    if (i < w || i >= w * (h - 1) || i % w === 0 || i % w === w - 1) {
      border++;
      background += pixels[i];
      if (data[k + 3] < 128) transparent++;
    }
  }
  const polarity = mode || (transparent > border / 4 ? 3 : background / border >= 128 ? 1 : 2);
  return pixels.map((value, i) => {
    const alpha = data[4 * i + 3];
    return Number(polarity === 3 ? alpha >= threshold : alpha > 64 && (polarity === 1 ? value < threshold : value >= threshold));
  });
}

// Marching squares on a padded image. Half-pixel crossings are integers on
// this doubled grid. Keep diagonally touching islands separate and manifold.
function contours(pixels: Uint8Array, w: number, h: number) {
  const stride = 2 * w + 3;
  const at = (x: number, y: number) => x < 0 || x >= w || y < 0 || y >= h ? 0 : pixels[y * w + x];
  const graph = new Map<number, number[]>();
  const link = (a: number, b: number) => {
    const edges = graph.get(a);
    if (edges) edges.push(b);
    else graph.set(a, [b]);
  };
  const segment = (a: number, b: number) => { link(a, b); link(b, a); };
  for (let y = -1; y < h; y++) {
    for (let x = -1; x < w; x++) {
      const corners = at(x, y) | at(x + 1, y) << 1 | at(x + 1, y + 1) << 2 | at(x, y + 1) << 3;
      if (!corners || corners === 15) continue;
      const c = 2 * x + 2 + stride * (2 * y + 2);
      const t = c - stride, r = c + 1, b = c + stride, l = c - 1;
      switch (corners) {
        case 1: case 14: segment(l, t); break;
        case 2: case 13: segment(t, r); break;
        case 3: case 12: segment(l, r); break;
        case 4: case 11: segment(b, r); break;
        case 5: segment(l, t); segment(b, r); break;
        case 6: case 9: segment(t, b); break;
        case 7: case 8: segment(l, b); break;
        case 10: segment(t, r); segment(l, b); break;
      }
    }
  }
  const rings: Point[][] = [];
  for (const start of graph.keys()) {
    const points: Point[] = [];
    let key = start, previous = -1;
    do {
      const links = graph.get(key)!;
      const next = links[0] === previous ? links[1] : links[0];
      if (key - previous !== next - key) points.push([key % stride, -Math.floor(key / stride)]);
      graph.delete(key);
      previous = key;
      key = next;
    } while (key !== start);
    if (points.length >= 3 && Math.abs(area(points)) >= 16) rings.push(points);
  }
  return rings.sort((a, b) => Math.abs(area(b)) - Math.abs(area(a)));
}

function area(points: Point[]) {
  return points.reduce((total, [x, y], i) => {
    const [u, v] = points[(i + 1) % points.length];
    return total + x * v - u * y;
  }, 0) / 2;
}

function inside(points: Point[], [x, y]: Point) {
  let contained = false;
  for (let i = 0; i < points.length; i++) {
    const [a, b] = points[i], [c, d] = points[(i + 1) % points.length];
    if ((b > y) !== (d > y) && x < a + (y - b) * (c - a) / (d - b)) contained = !contained;
  }
  return contained;
}

// Iterative Douglas–Peucker simplification on a closed curve. The doubled
// raster coordinates give a half-pixel tolerance without rounding the paths.
function simplify(ring: Point[], pixels: number, closed = true) {
  if (!pixels || ring.length <= 8) return ring;
  const keep = new Set([0]);
  if (!closed) keep.add(ring.length - 1);
  const ranges = [[0, closed ? ring.length : ring.length - 1]];
  while (ranges.length) {
    const [start, end] = ranges.pop()!;
    const [x, y] = ring[start], [u, v] = ring[end % ring.length];
    const dx = u - x, dy = v - y, length2 = dx * dx + dy * dy;
    let best = (2 * pixels) ** 2, index = -1;
    for (let i = start + 1; i < end; i++) {
      const a = ring[i][0] - x, b = ring[i][1] - y;
      const t = length2 ? Math.max(0, Math.min(1, (a * dx + b * dy) / length2)) : 0;
      const d = (a - t * dx) ** 2 + (b - t * dy) ** 2;
      if (d > best) { best = d; index = i; }
    }
    if (index > start) {
      keep.add(index);
      ranges.push([start, index], [index, end]);
    }
  }
  const result = ring.filter((_, i) => keep.has(i));
  if (!closed) return result;
  return result.length >= 3 && Math.abs(1 - area(result) / area(ring)) < .12 ? result : ring;
}

// Read each horizontal diameter from bottom to top. A lathe recovers the
// complete outer surface of an upright rotationally symmetric silhouette.
function latheProfile(data: Uint8Array, w: number, h: number, p: Record<string, number>, zh: boolean) {
  const profile: Point[] = [];
  let gap = false;
  for (let y = h - 1; y >= 0; y--) {
    const row = data.subarray(y * w, (y + 1) * w);
    const span = row.lastIndexOf(1) - row.indexOf(1) + 1;
    if (span < 2) { if (profile.length) gap = true; continue; }
    if (gap) throw new Error(zh ? "轮廓有断层，请使用单个直立物体的正视图。" : "Use an upright silhouette without gaps.");
    profile.push([span, profile.length * 2]);
  }
  if (profile.length < 4) throw new Error(zh ? "未识别出直立轮廓，请调整前景或阈值。" : "No vertical profile. Adjust mask or threshold.");
  const scale = p.profileHeight / profile.length / 2;
  profile[profile.length - 1][1] = profile.length * 2;
  const path = simplify(profile, p.simplify, false).map(([r, z]) =>
    "(" + (r * scale * p.diameterScale).toFixed(6) + "," + (z * scale).toFixed(6) + ")");
  return "revolve([" + path.join(",") + "],segs=" + p.segments + ")";
}

export function traceSolid(image: TraceImage, p: Record<string, number>, color: string, zh: boolean, lathe = false) {
  const { width, height } = image;
  if (width < 1 || height < 1 || width > traceResolution || height > traceResolution || image.data.length !== width * height * 4) {
    throw new Error(zh ? "图片尺寸无效。" : "Invalid image size.");
  }
  const data = mask(image, p.threshold, p.polarity);
  if (lathe) return latheProfile(data, width, height, p, zh) + finish(color, "Profile", .05, .5);
  const raw = contours(data, width, height);
  if (raw.length === 0) throw new Error(zh ? "没有提取到轮廓，请调整前景或阈值。" : "No outline. Adjust the foreground or threshold.");
  if (raw.length > 32 || raw.reduce((total, ring) => total + ring.length, 0) > 1800) throw new Error(zh ?
    "轮廓太复杂，请调整阈值或改用背景干净的图标。" : "Too many contours. Adjust threshold or use a simpler silhouette.");
  const parents = raw.map((ring, i) => {
    for (let j = i - 1; j >= 0; j--) if (inside(raw[j], ring[0])) return j;
    return -1;
  });
  const simple = raw.map(ring => simplify(ring, p.simplify));
  // Preserve holes and small islands near a boundary.
  const loops = simple.some((ring, i) => parents[i] >= 0 && !inside(simple[parents[i]], ring[0])) ? raw : simple;
  const depth = (i: number): number => parents[i] === -1 ? 0 : 1 + depth(parents[i]);
  const xs = loops.flat().map(v => v[0]), ys = loops.flat().map(v => v[1]);
  const cx = (Math.max(...xs) + Math.min(...xs)) / 2, cy = (Math.max(...ys) + Math.min(...ys)) / 2;
  const scale = p.traceWidth / (Math.max(...xs) - Math.min(...xs));
  const path = (ring: Point[], hole: boolean) => {
    const points = (area(ring) < 0) === hole ? ring : [...ring].reverse();
    return "[" + points.map(([x, y]) =>
      "(" + ((x - cx) * scale).toFixed(6) + "," + ((y - cy) * scale).toFixed(6) + ")").join(",") + "]";
  };
  const solids: string[] = [];
  for (const [i, ring] of loops.entries()) {
    if (depth(i) % 2) continue;
    const holes = loops.filter((_, j) => parents[j] === i).map(child => path(child, true));
    solids.push("extrude2d(" + path(ring, false) + ",0," + p.thickness +
      (holes.length ? ",holes=[" + holes.join(",") + "]" : "") + ")");
  }
  return solids.map((s, i) => i ? " | add(" + s + ")" : s).join("") + finish(color, "Outline", .16, .5);
}
