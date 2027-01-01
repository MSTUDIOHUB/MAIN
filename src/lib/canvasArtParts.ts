import { fitPartEdges } from "./canvasPartEdges";

/** Vertex coordinates are pixel boundaries. Test cell centres so touching
 * polygons share an edge without duplicating, smoothing or dropping a cell. */
export type Vertex = { x: number; y: number };
export type PartRegion = { name: string; points: Vertex[]; reveal?: string };
export type PartIssue = "name" | "duplicate" | "points" | "empty" | "overlap" | "body" | "transparent" | "opaque";
export type PartMap = {
  owner: Uint8Array;
  counts: number[];
  issue?: { code: PartIssue; index: number };
};
export const MAX_PARTS = 32; // bound the number of full-resolution PNG encodes in one export

function fillPolygon(points: Vertex[], width: number, height: number, paint: (start: number, end: number) => void) {
  let low = height, high = 0;
  for (const { x, y } of points) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    low = Math.min(low, y);
    high = Math.max(high, y);
  }
  const crossings: number[] = [];
  for (let y = Math.max(0, Math.floor(low)); y < Math.min(height, high); y++) {
    const cy = y + .5;
    crossings.length = 0;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const a = points[j], b = points[i];
      if ((a.y > cy) !== (b.y > cy)) crossings.push(a.x + (cy - a.y) * (b.x - a.x) / (b.y - a.y));
    }
    crossings.sort((a, b) => a - b);
    for (let i = 0; i < crossings.length; i += 2) {
      const left = Math.max(0, Math.ceil(crossings[i] - .5));
      const right = Math.min(width, Math.ceil(crossings[i + 1] - .5));
      if (left < right) paint(y * width + left, y * width + right);
    }
  }
}

/** Index zero belongs to the remaining body. Positive indices address parts.
 * Alpha is used for validation only. Even translucent pixels retain their RGBA. */
export function mapParts(image: Pick<ImageData, "width" | "height" | "data">, parts: PartRegion[], snap = false): PartMap {
  const { width, height, data } = image;
  if (data.length !== width * height * 4 || parts.length > MAX_PARTS) throw RangeError("Invalid part map");
  const owner = new Uint8Array(width * height);
  const counts = new Array<number>(parts.length + 1).fill(0);
  const map: PartMap = { owner, counts };
  const names = new Set<string>();
  let visible = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i]) visible++;
  if (!visible) map.issue = { code: "transparent", index: -1 };
  else if (visible === owner.length) map.issue = { code: "opaque", index: -1 };
  parts.forEach(({ name, points }, index) => {
    const key = name.trim().toLowerCase();
    if (!key || /[\\/:*?"<>|\u0000-\u001f]/.test(key)) map.issue ??= { code: "name", index };
    if (names.has(key)) map.issue ??= { code: "duplicate", index };
    names.add(key);
    if (points.length < 3) {
      map.issue ??= { code: "points", index };
      return;
    }
    fillPolygon(points, width, height, (start, end) => {
      for (let i = start; i < end; i++) {
        if (owner[i]) {
          if (snap) continue;
          map.issue ??= { code: "overlap", index };
          continue;
        }
        owner[i] = index + 1;
        if (data[i * 4 + 3]) counts[index + 1]++;
      }
    });
    if (!counts[index + 1]) map.issue ??= { code: "empty", index };
  });
  counts[0] = visible - counts.reduce((n, size) => n + size, 0);
  if (!counts[0]) map.issue ??= { code: "body", index: -1 };
  if (snap && !map.issue) {
    snapFragments(image, map);
    fitPartEdges(image, map);
    snapFragments(image, map);
  }
  return map;
}

// A loose lasso can cut the tip off a nearby silhouette, or leave a tip of the
// selected limb behind. Move a disconnected fragment only when it adjoins a
// larger fragment across the cut. Preserve floating details and exact manual masks.
function snapFragments({ data, width }: Pick<ImageData, "width" | "data">, { owner, counts }: PartMap) {
  const queue = new Uint32Array(counts.reduce((n, v) => n + v, 0));
  const visited = new Uint8Array(owner.length);
  const largest = new Uint32Array(counts.length);
  function flood(start: number, pass: number, edges?: Uint32Array) {
    const index = owner[start];
    let tail = 1;
    visited[start] = pass;
    queue[0] = start;
    function visit(p: number) {
      if (!data[p*4+3]) return;
      if (owner[p] !== index) {
        if (edges) edges[owner[p]]++;
      } else if (visited[p] !== pass) {
        visited[p] = pass;
        queue[tail++] = p;
      }
    }
    for (let i = 0; i < tail; i++) {
      const p = queue[i], x = p % width;
      for (let j = p-width; j <= p+width; j += width) {
        if (x) visit(j-1);
        if (j !== p) visit(j);
        if (x+1 < width) visit(j+1);
      }
    }
    return tail;
  }
  for (let p=0; p<owner.length; p++) if (data[4*p+3] && !visited[p]) {
    const index = owner[p];
    largest[index] = Math.max(largest[index], flood(p,1));
  }
  const edges = new Uint32Array(counts.length);
  for (let p=0; p<owner.length; p++) if (data[4*p+3] && visited[p] === 1) {
    const index = owner[p];
    const size = flood(p,2,edges.fill(0));
    if (size >= largest[index]) continue;
    const neighbour = edges.indexOf(Math.max(...edges));
    if (!edges[neighbour] || size >= largest[neighbour]) continue;
    for (let i=0; i<size; i++) owner[queue[i]] = neighbour;
    counts[neighbour] += size;
    counts[index] -= size;
  }
}

/** Output always spans the original image. An aligned damage painting can
 * replace the selected cells in an additional state, never in the base layers. */
export function drawPart(source: Uint8ClampedArray, map: PartMap, layer: number,
  output: Uint8ClampedArray, damage?: Uint8ClampedArray) {
  if (source.length !== map.owner.length * 4 || output.length !== source.length ||
      (damage && damage.length !== source.length)) throw RangeError("Mismatched layer size");
  const target = new Uint32Array(output.buffer, output.byteOffset, map.owner.length);
  const raw = new Uint32Array(source.buffer, source.byteOffset, map.owner.length);
  const alternate = damage && new Uint32Array(damage.buffer, damage.byteOffset, map.owner.length);
  for (let i = 0; i < target.length; i++) {
    const selected = map.owner[i] === layer;
    target[i] = alternate ? (selected ? alternate[i] : raw[i]) : selected ? raw[i] : 0;
  }
}

// Sprite Forge breakable_parts guards the untouched figure (72% agreement)
// and the area of a single painted change (at most 60% of the figure).
export function damageIssue(source: Uint8ClampedArray, map: PartMap, layer: number, damage: Uint8ClampedArray) {
  if (source.length !== damage.length) return "size";
  let same = 0, rest = 0, changed = 0, affected = 0;
  for (let i = 0; i < map.owner.length; i++) {
    const p = i * 4;
    if (!source[p + 3] && !damage[p + 3]) continue;
    const diff = Math.abs(source[p] - damage[p]) + Math.abs(source[p + 1] - damage[p + 1])
      + Math.abs(source[p + 2] - damage[p + 2]) + Math.abs(source[p + 3] - damage[p + 3]);
    if (map.owner[i] === layer) {
      if (diff) {
        changed++;
        if (source[p + 3]) affected++;
      }
    } else if (source[p + 3]) {
      rest++;
      if (damage[p + 3] && diff < 48) same++;
    }
  }
  if (!changed) return "unchanged";
  if (affected > .6 * (rest + map.counts[layer])) return "large";
  if (!rest || same < .72 * rest) return "misaligned";
}
