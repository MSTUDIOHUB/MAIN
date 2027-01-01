import { renderPixelArt, type PixelOptions, type PixelRaster } from "./canvasPixelArt";

self.onmessage = (event: MessageEvent<{ input: PixelRaster; options: PixelOptions }>) => {
  try {
    const { image, missingMatte } = renderPixelArt(event.data.input, event.data.options);
    let clearPixels = 0;
    for (let i = 3; i < image.data.length; i += 4) if (image.data[i] === 0) clearPixels++;
    self.postMessage({ result: { ...image, missingMatte, clearPixels } }, { transfer: [image.data.buffer] });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
