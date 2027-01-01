import type { PixelRaster } from "./canvasPixelArt";
import { decode, surface } from "./canvasImageData";

// Keep normalized coordinates relative to the entire original, including transparent
// margins. A neutral backing keeps dark outlines visible to RGB-only decoders.
export function visionView(source: ImageData) {
  const { width, height } = source;
  const scale = Math.min(1, 1536 / Math.max(width, height));
  const canvas = surface(width, height);
  canvas.putImageData(source, 0, 0);
  const view = surface(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  view.fillStyle = "#e0e0e0";
  view.fillRect(0, 0, view.canvas.width, view.canvas.height);
  view.drawImage(canvas.canvas, 0, 0, view.canvas.width, view.canvas.height);
  canvas.canvas.width = 0;
  return view.canvas.toDataURL();
}

// Fit reference to the local renderer's supported sizes without centre-cropping
// or distorting the input. Undo only that transform when reading the result.
export function repairView(guide: PixelRaster, key: string, pixel: boolean) {
  const { width: w, height: h } = guide;
  const scale = Math.min(1536 / Math.max(w,h), Math.max(1, 256 / Math.min(w,h)));
  const sw = Math.max(1, Math.round(w*scale)), sh = Math.max(1, Math.round(h*scale));
  const aligned = (v: number) => Math.max(256, Math.ceil(v/16)*16);
  const width = aligned(sw), height = aligned(sh);
  const x = Math.floor((width-sw)/2), y = Math.floor((height-sh)/2);
  const canvas = surface(w,h);
  const frame = canvas.createImageData(w,h);
  frame.data.set(guide.data);
  canvas.putImageData(frame,0,0);
  const input = surface(width,height);
  input.fillStyle = key;
  input.fillRect(0,0,width,height);
  input.imageSmoothingEnabled = !pixel;
  input.drawImage(canvas.canvas,x,y,sw,sh);
  canvas.canvas.width = 0;
  const picture = { url: input.canvas.toDataURL(), width, height };
  return { picture, async read(url: string) {
    const image = await decode(url);
    if (image.width !== width || image.height !== height) throw Error("Unexpected local render size");
    const restored = surface(w,h);
    restored.imageSmoothingEnabled = !pixel;
    restored.drawImage(image,x,y,sw,sh,0,0,w,h);
    return restored.getImageData(0,0,w,h);
  }};
}
