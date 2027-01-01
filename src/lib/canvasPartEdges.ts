import type { PartMap } from "./canvasArtParts";
import type { PixelRaster } from "./canvasPixelArt";

/** Seeded watershed. Build a band *inside the painted silhouette*, growing out
 * from proposed seams. Keep both interiors fixed and flood the ambiguous band
 * across low-contrast edges first. No image-specific colours, labels or joints. */
export function fitPartEdges({ data, width }: PixelRaster, { owner, counts }: PartMap) {
  const distance = new Uint16Array(owner.length).fill(65535);
  const queue = new Uint32Array(counts.reduce((n, v) => n + v, 0));
  const deepest = counts.map(() => 0);
  let tail = 0;
  function border(i: number, j: number) {
    if (owner[i] === owner[j] || !data[4*j+3]) return;
    if (distance[i]) { distance[i] = 0; queue[tail++] = i; }
    if (distance[j]) { distance[j] = 0; queue[tail++] = j; }
  }
  for (let i=0; i<owner.length; i++) if (data[4*i+3]) {
    if (i%width) border(i,i-1);
    if (i>=width) border(i,i-width);
  }
  function spread(i: number, d: number) {
    if (distance[i] !== 65535 || !data[4*i+3]) return;
    deepest[owner[i]] = Math.max(deepest[owner[i]], d);
    distance[i] = d;
    queue[tail++] = i;
  }
  for (let k=0; k<tail; k++) {
    const i=queue[k], x=i%width, d=distance[i]+1;
    if (x) spread(i-1,d);
    if (x+1<width) spread(i+1,d);
    spread(i-width,d);
    spread(i+width,d);
  }
  const radii = counts.map((n,i)=>Math.min(deepest[i], Math.ceil(Math.sqrt(n)/3)));
  // Use a similar scale on both sides of a seam, even for a large body.
  radii[0] = Math.min(radii[0], Math.max(...radii.slice(1)));
  const costs = new Uint16Array(owner.length).fill(256);
  const buckets: number[][] = Array.from({length:256}, () => []);
  for (let k=0; k<tail; k++) {
    const i=queue[k];
    if (distance[i] >= radii[owner[i]]) {
      costs[i] = 0;
      if (distance[i] === radii[owner[i]]) buckets[0].push(i);
    }
  }
  function expand(i: number, j: number, cost: number) {
    if (!data[4*j+3] || costs[j] <= cost) return;
    const next = Math.max(cost, Math.abs(data[4*i]-data[4*j]), Math.abs(data[4*i+1]-data[4*j+1]),
      Math.abs(data[4*i+2]-data[4*j+2]), Math.abs(data[4*i+3]-data[4*j+3]));
    if (next >= costs[j]) return;
    costs[j] = next;
    counts[owner[j]]--;
    owner[j] = owner[i];
    counts[owner[j]]++;
    buckets[next].push(j);
  }
  for (let cost=0; cost<buckets.length; cost++) {
    const bucket=buckets[cost];
    for (let k=0; k<bucket.length; k++) {
      const i=bucket[k], x=i%width;
      if (costs[i] !== cost) continue;
      if (x) expand(i,i-1,cost);
      if (x+1<width) expand(i,i+1,cost);
      expand(i,i-width,cost);
      expand(i,i+width,cost);
    }
    bucket.length=0;
  }
}
