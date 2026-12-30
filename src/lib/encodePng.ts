import { zlibSync } from "fflate";

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

// Worker-safe RGB8 / RGBA8. Emit pixel data, never camera EXIF, user filenames
// or an original image outside the calibrated region.
export function encodePng(width: number, height: number, pixels: Uint8Array, channels: 3 | 4) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
      width * height * channels !== pixels.length) throw Error("Invalid PNG dimensions.");
  const stride = width * channels;
  const rows = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const row = (stride + 1) * y;
    rows[row] = 1; // Sub filter
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x;
      rows[row + x + 1] = pixels[i] - (x < channels ? 0 : pixels[i - channels]);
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
  header.set([8, channels === 3 ? 2 : 6], 8);
  chunk("IHDR", header);
  chunk("IDAT", data);
  chunk("IEND", new Uint8Array());
  return png;
}
