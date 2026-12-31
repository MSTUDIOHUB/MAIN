// Compare decoded pixels, not PNG byte streams. A silhouette ignores palette,
// transparent padding and translation. Opaque backgrounds have no alpha mask.
export interface ImageSample {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export interface ImageVersion {
  readonly path: string;
  readonly digest: string;
}

interface Shape {
  readonly visible: number;
  readonly bounds: readonly [number, number, number, number] | null;
}

function shape({ width, height, data }: ImageSample): Shape {
  let left = width, top = height, right = -1, bottom = -1, visible = 0;
  for (let i = 0; i < width * height; i++) {
    if (!data[i * 4 + 3]) continue;
    const x = i % width, y = Math.floor(i / width);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
    visible++;
  }
  if (!visible) return { visible, bounds: null };
  return { visible, bounds: [left, top, right - left + 1, bottom - top + 1] };
}

function samePixels(a: ImageSample, b: ImageSample) {
  if (a.width !== b.width || a.height !== b.height) return false;
  for (let i = 0; i < a.data.length; i += 4) {
    if (a.data[i + 3] !== b.data[i + 3] || (a.data[i + 3] &&
        (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2]))) return false;
  }
  return true;
}

// Compare foreground at native resolution, centred within its visible bounds.
// This deliberately ignores transparent padding and never infers a subject
// from colour. Without a transparent background only pixel identity is known.
function overlap(a: ImageSample, first: Shape, b: ImageSample, second: Shape) {
  if (!first.bounds || !second.bounds || first.visible === a.width * a.height || second.visible === b.width * b.height) return null;
  const [ax, ay, aw, ah] = first.bounds, [bx, by, bw, bh] = second.bounds;
  const width = Math.min(aw, bw), height = Math.min(ah, bh);
  const x1 = ax + Math.floor((aw - width) / 2), x2 = bx + Math.floor((bw - width) / 2);
  const y1 = ay + Math.floor((ah - height) / 2), y2 = by + Math.floor((bh - height) / 2);
  let intersection = 0;
  for (let y = 0; y < height; y++) {
    let i = ((y + y1) * a.width + x1) * 4 + 3;
    let j = ((y + y2) * b.width + x2) * 4 + 3;
    for (let x = 0; x < width; x++, i += 4, j += 4) {
      if (a.data[i] && b.data[j]) intersection++;
    }
  }
  return intersection / (first.visible + second.visible - intersection);
}

export function measureImageSet(samples: readonly ImageSample[]) {
  const shapes = samples.map(shape);
  const images = samples.map(({ width, height }, index) => ({
    index: index + 1, width, height, visible: shapes[index].visible, bounds: shapes[index].bounds,
  }));
  const pairs = samples.flatMap((a, i) => samples.slice(i + 1).map((b, j) => {
    const k = i + j + 1;
    const iou = overlap(a, shapes[i], b, shapes[k]);
    return { pair: [i + 1, k + 1], identical: samePixels(a, b),
      silhouetteIoU: iou === null ? null : Number(iou.toFixed(4)) };
  }));
  return { images, pairs };
}

export type ImageMeasurements = ReturnType<typeof measureImageSet>;

/** One bounded, numbered contact sheet uses the existing single visual slot.
 * Pixel sprites are enlarged only by integer multiples, without interpolation. */
export async function inspectImagePixels(urls: readonly string[], signal: AbortSignal) {
  const columns = Math.min(3, urls.length);
  const cell = urls.length === 1 ? 768 : 384;
  const sheet = document.createElement("canvas");
  sheet.width = columns * cell;
  sheet.height = Math.ceil(urls.length / columns) * (cell + 28);
  const ctx = sheet.getContext("2d");
  if (!ctx) throw new Error("Image preview unavailable.");
  ctx.fillStyle = "#262934";
  ctx.fillRect(0, 0, sheet.width, sheet.height);
  ctx.font = "bold 18px sans-serif";
  const samples: ImageSample[] = [];
  let total = 0;
  for (const [i, url] of urls.entries()) {
    signal.throwIfAborted();
    const image = new Image();
    image.src = url;
    await image.decode();
    signal.throwIfAborted();
    const width = image.naturalWidth, height = image.naturalHeight;
    total += width * height;
    if (!width || !height || width > 8192 || height > 8192 || total > 12_000_000) {
      throw new Error("Image set exceeds the 12 MP inspection limit. Use smaller exports or fewer images.");
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const source = canvas.getContext("2d");
    if (!source) throw new Error("Cannot read image pixels.");
    source.drawImage(image, 0, 0);
    samples.push(source.getImageData(0, 0, width, height));
    const x = (i % columns) * cell, y = Math.floor(i / columns) * (cell + 28);
    ctx.fillStyle = "#fff";
    ctx.fillText(String(i + 1), x + 10, y + 21);
    ctx.fillStyle = "#878991";
    ctx.fillRect(x + 2, y + 28, cell - 4, cell - 4);
    const fit = (cell - 16) / Math.max(width, height);
    const scale = fit > 1 ? Math.floor(fit) : fit;
    ctx.imageSmoothingEnabled = scale < 1;
    ctx.drawImage(canvas, x + Math.floor((cell - width * scale) / 2),
      y + 28 + Math.floor((cell - height * scale) / 2), width * scale, height * scale);
    canvas.width = 0;
  }
  return { measurements: measureImageSet(samples), preview: sheet.toDataURL("image/png") };
}
