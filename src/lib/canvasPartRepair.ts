import { drawPart, type PartMap, type PartRegion } from "./canvasArtParts";
import type { PartPlan } from "./canvasPartVision";
import { DEFAULT_PIXEL_OPTIONS, processPixelArt, type PixelRaster } from "./canvasPixelArt";
import { matchSpritePalette } from "./canvasPixelPalette";

export function planRegions(plan: PartPlan, width: number, height: number): PartRegion[] {
  return plan.parts.map(({ name, polygon, reveal }) => ({
    name, reveal, points: polygon.map(([x, y]) => ({ x: Math.round(x * width / 1000), y: Math.round(y * height / 1000) })),
  }));
}

/** Multi-source distances in the current image. The seed set comes entirely from
 * the painted silhouette and the accepted selections. The outside edge is also
 * transparent, including for tight crops. */
function distances({ width, data }: PixelRaster, map: PartMap, fromBody: boolean, queue: Uint32Array) {
  const d = new Uint16Array(map.owner.length).fill(65535);
  let size = 0;
  for (let i = 0; i < d.length; i++) {
    const alpha = data[4*i+3];
    const seed = fromBody ? !map.owner[i] && alpha === 255
      : !alpha || i < width || i >= d.length - width || i % width === 0 || i % width === width - 1;
    if (seed) { queue[size++] = i; d[i] = 0; }
  }
  const visit = (i: number, next: number) => {
    if (d[i] !== 65535 || (fromBody && !data[4*i+3])) return;
    d[i] = next;
    queue[size++] = i;
  };
  for (let j = 0; j < size; j++) {
    const i = queue[j], x = i % width, next = d[i] + 1;
    if (x) visit(i - 1, next);
    if (x + 1 < width) visit(i + 1, next);
    if (i >= width) visit(i - width, next);
    if (i + width < d.length) visit(i + width, next);
  }
  return { d, size };
}

export type Underpaint = { guide: PixelRaster; mask: Uint8Array; count: number; background: string };

/** Make an image-to-image guide by extending the visible core into the space
 * behind its joints. The image model supplies the actual new surface. */
export function prepareUnderpaint(image: PixelRaster, map: PartMap, reach = 1): Underpaint {
  const { width, height, data } = image;
  if (map.issue || map.owner.length !== width * height || data.length !== 4 * width * height ||
      !Number.isFinite(reach) || reach <= 0) throw Error("Invalid part selection");
  const queue = new Uint32Array(map.owner.length);
  const outside = distances(image, map, false, queue).d;
  const { d, size } = distances(image, map, true, queue);
  const mask = new Uint8Array(map.owner.length);
  const guide = { width, height, data: new Uint8ClampedArray(data.length) };
  drawPart(data, map, 0, guide.data);
  let count = 0;
  // Average inward neighbours in wavefront order so narrow outlines are not
  // repeated as separate objects. Limit extension to the joint's local thickness.
  for (let k = 0; k < size; k++) {
    const i = queue[k];
    if (!d[i] || !map.owner[i] || data[i*4+3] !== 255 || d[i] > reach * outside[i]) continue;
    let r = 0, g = 0, b = 0, samples = 0;
    for (let v = -1; v <= 1; v++) {
      for (let u = -1; u <= 1; u++) {
        const j = i + v * width + u;
        if (d[j] >= d[i] || guide.data[4*j+3] !== 255) continue;
        r += guide.data[4*j]; g += guide.data[4*j+1]; b += guide.data[4*j+2]; samples++;
      }
    }
    if (!samples) continue;
    guide.data.set([r/samples, g/samples, b/samples, 255], 4*i);
    mask[i] = 1;
    count++;
  }
  // Choose a key from the least represented saturated colours in this source.
  const choices = [[255,0,255],[0,255,255],[0,255,0],[0,0,255],[255,255,0],[255,0,0]];
  const scores = choices.map(([r,g,b]) => {
    let score = 0;
    for (let i=0; i<data.length; i+=4) if (data[i+3]) {
      score += 1 / (1 + (data[i]-r)**2 + (data[i+1]-g)**2 + (data[i+2]-b)**2);
    }
    return score;
  });
  const key = choices[scores.indexOf(Math.min(...scores))];
  for (let i=0; i<data.length; i+=4) {
    const a = guide.data[i+3]/255;
    if (a === 1) continue;
    for (let j=0; j<3; j++) guide.data[i+j] = guide.data[i+j]*a + key[j]*(1-a);
    guide.data[i+3] = 255;
  }
  return { guide, mask, count, background: "#" + key.map(c=>c.toString(16).padStart(2,"0")).join("") };
}

export function repairPrompt(plan: PartPlan, background: string, regions?: PartRegion[]) {
  return [
    "Redraw this isolated central body in place. Finish missing surfaces at the exposed joints. Match the reference shape and pose, perspective, shading and outline.",
    plan.body, ...(regions ?? plan.parts).map(p => p.reveal || "Complete the attachment under " + p.name),
    "Keep the background flat solid "+background+". No additional objects, detached pieces, labels or shadows.",
  ].join("\n");
}

export function repairedBody(image: PixelRaster, map: PartMap, under: Underpaint, candidate: PixelRaster, pixel = false) {
  if (candidate.width !== image.width || candidate.height !== image.height || under.mask.length !== map.owner.length)
    throw Error("Unexpected repair dimensions");
  const restored = processPixelArt(candidate, {
    ...DEFAULT_PIXEL_OPTIONS, key: "custom", keyColor: under.background, removeShadows: true,
  });
  if (pixel) matchSpritePalette(restored.data, image.data, under.mask);
  const data = new Uint8ClampedArray(image.data.length);
  drawPart(image.data, map, 0, data);
  let count = 0;
  // Every introduced pixel is strictly behind a fully opaque, detached pixel.
  // Source-over composition therefore recovers even the translucent original edges.
  for (let p = 0; p < under.mask.length; p++) {
    const i = 4 * p;
    if (!under.mask[p] || !map.owner[p] || image.data[i+3] !== 255 || !restored.data[i+3]) continue;
    data.set(restored.data.subarray(i, i+4), i);
    count++;
  }
  return { data, count };
}
