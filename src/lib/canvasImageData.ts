import { needsProcessing } from "./canvasArtwork";
import type { PixelOptions, PixelRaster } from "./canvasPixelArt";

export type Picture = { url: string; width: number; height: number; clearPixels?: number; missingMatte?: boolean };
export const maxImageBytes = 16 * 1024 * 1024;

export function oversizedPng(image: Picture) {
  const length = image.url.length - image.url.indexOf(",") - 1;
  const padding = image.url.endsWith("==") ? 2 : image.url.endsWith("=") ? 1 : 0;
  return length * .75 - padding > maxImageBytes;
}

// JPEG and WebP can expand past the vault limit when normalized to PNG.
// Always resample the source, and only after the user chooses a smaller copy.
export async function smallerCopy(image: Picture) {
  const original = await decode(image.url);
  let copy = image;
  while (oversizedPng(copy)) {
    const scale = Math.sqrt(maxImageBytes / (.75 * copy.url.length)) * .95;
    const width = Math.max(1, Math.floor(copy.width * scale));
    const height = Math.max(1, Math.floor(copy.height * scale));
    const ctx = surface(width, height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(original, 0, 0, width, height);
    copy = { width, height, url: ctx.canvas.toDataURL() };
  }
  return copy;
}

export async function decode(url: string) {
  if (!/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(url)) throw Error("Invalid local image");
  const image = new Image();
  image.src = url;
  await image.decode();
  if (!image.width || !image.height || Math.max(image.width, image.height) > 8192 || image.width * image.height > 16_777_216)
    throw Error("Image exceeds 8192 px per side or 16 MP");
  return image;
}

export function surface(width: number, height: number) {
  const el = document.createElement("canvas");
  el.width = width;
  el.height = height;
  const context = el.getContext("2d");
  if (!context) throw Error("Canvas unavailable");
  return context;
}

export async function openPicture(url: string): Promise<Picture> {
  const image = await decode(url);
  if (!url.startsWith("data:image/png;")) {
    const ctx = surface(image.width, image.height);
    ctx.drawImage(image, 0, 0);
    url = ctx.canvas.toDataURL();
  }
  return { url, width: image.width, height: image.height };
}

export async function processPicture(original: Picture, options: PixelOptions, signal: AbortSignal): Promise<Picture> {
  if (!needsProcessing(options)) return original;
  if (options.pixel && (!Number.isInteger(options.height) || options.height < 8 || options.height > 1024))
    throw Error("8–1024 px");
  const image = await decode(original.url);
  if (signal.aborted) throw new DOMException("Canceled", "AbortError");
  const ctx = surface(original.width, original.height);
  ctx.drawImage(image, 0, 0);
  const { data, width, height } = ctx.getImageData(0, 0, original.width, original.height);
  const worker = new Worker(new URL("./canvasImageWorker.ts", import.meta.url), { type: "module" });
  try {
    const result = await new Promise<PixelRaster & Pick<Picture, "clearPixels" | "missingMatte">>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Canceled", "AbortError")), { once: true });
      worker.onmessage = ({ data }) => data.error ? reject(Error(data.error)) : resolve(data.result);
      worker.onerror = event => reject(Error(event.message || "Image processing failed"));
      worker.postMessage({ input: { data, width, height }, options }, [data.buffer]);
    });
    const output = surface(result.width, result.height);
    output.putImageData(new ImageData(new Uint8ClampedArray(result.data), result.width, result.height), 0, 0);
    const { width: w, height: h, clearPixels, missingMatte } = result;
    return { url: output.canvas.toDataURL(), width: w, height: h, clearPixels, missingMatte };
  } finally {
    worker.terminate();
  }
}
