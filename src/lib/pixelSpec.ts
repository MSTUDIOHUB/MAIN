import { encodePng } from "./encodePng";

// A local renderer for one frame and palette of the public PixelSpec v1 data
// format. No script, path, image service, canvas or DOM is involved.
type Fields = Record<string, unknown>;
const LIMIT = 256;

function check(valid: unknown, hint: string): asserts valid {
  if (!valid) throw Error(hint);
}

function fields(value: unknown, label: string): Fields {
  check(value && typeof value === "object" && !Array.isArray(value), label + " must be an object.");
  return value as Fields;
}

function integer(value: unknown, label: string): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= 1_000_000,
    label + " must be an integer in range.");
  return value;
}

function flag(value: unknown): boolean {
  check(value === undefined || typeof value === "boolean", "Use true or false for layer flags.");
  return value === true;
}

function pair(value: unknown, label: string) {
  check(Array.isArray(value) && value.length === 2, label + " requires [x,y].");
  return [integer(value[0], label), integer(value[1], label)];
}

function rgba(value: unknown): number {
  check(typeof value === "string" && /^#?(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})$/i.test(value),
    "Use hex palette colors, e.g. #88aaff.");
  const hex = value.replace(/^#/, "");
  const n = parseInt((hex.length < 5 ? hex.replace(/./g, "$&$&") : hex).padEnd(8, "f"), 16);
  return n & 255 ? n : 0;
}

function rowPixels(row: unknown, compressed: boolean): string[] {
  check(typeof row === "string", "Each row must be a string.");
  if (!compressed) {
    check(row.length <= LIMIT * 2, "Row too wide.");
    return Array.from(row);
  }
  const pixels: string[] = [];
  let count = "";
  for (const char of row) {
    if (/\d/.test(char)) {
      count += char;
      check(count.length <= 3, "Invalid segment length.");
    } else {
      const size = count === "" ? 1 : Number(count);
      check(size > 0 && size + pixels.length <= LIMIT, "Segment exceeds row limit.");
      for (let i = 0; i < size; i++) pixels.push(char);
      count = "";
    }
  }
  check(!count, "Segment requires a symbol after the count.");
  return pixels;
}

function brightness(n: number) {
  return (n >>> 24) * 299 + ((n >>> 16) & 255) * 587 + ((n >>> 8) & 255) * 114;
}

export function renderPixelSpec(value: unknown, variant?: string, frame?: string) {
  const spec = fields(value, "PixelSpec");
  check(spec.schema === "codeart2d.pixelspec.v1" || spec.schema === "codeart.pixelspec.v1",
    "Expected schema codeart2d.pixelspec.v1.");
  const [width, height] = pair(spec.canvas, "canvas");
  check(width >= 1 && height >= 1 && width <= LIMIT && height <= LIMIT, "Canvas edges must be 1–256 pixels.");
  const palette = new Map<string, number>();
  for (const [key, color] of Object.entries(fields(spec.palette, "palette"))) {
    check(Array.from(key).length === 1 && key !== "." && key !== " ", "Use one symbol per palette color. Dot and space are transparent.");
    palette.set(key, rgba(color));
  }
  if (variant) {
    const choice = fields(fields(spec.variants, "variants")[variant], "Named variant " + variant);
    for (const [key, color] of Object.entries(choice)) {
      check(palette.has(key), "Variant must override a base color.");
      palette.set(key, rgba(color));
    }
  }
  const colorOf = (key: unknown) => {
    check(typeof key === "string" && palette.has(key), "Missing palette color for " + String(key).slice(0, 20));
    return palette.get(key)!;
  };
  const current = frame ? fields(Array.isArray(spec.frames) && spec.frames.find(item => item?.name === frame), "Frame " + frame) : {};
  const overrides = fields(current.layers ?? {}, "frame.layers");
  const flip = flag(current.flip_x);
  check(Array.isArray(spec.layers) && spec.layers.length && spec.layers.length <= 32, "Use 1–32 layers.");
  const layers = spec.layers.map(item => fields(item, "layer"));
  const names = new Set(layers.map(layer => layer.name));
  check(names.size === layers.length && [...names].every(name => typeof name === "string" && name), "Each layer needs a unique name.");
  check(Object.keys(overrides).every(key => names.has(key)), "Frame overrides an unknown layer.");
  const pixels = new Uint32Array(width * height);
  for (const layer of layers.sort((a, b) => integer(a.z ?? 0, "z") - integer(b.z ?? 0, "z"))) {
    const name = String(layer.name);
    const change = fields(Object.prototype.hasOwnProperty.call(overrides, name) ? overrides[name] : {}, "frame layer");
    if (flag(change.hidden ?? layer.hidden)) continue;
    let grid = "segments" in change || "rows" in change ? change : layer;
    if (typeof grid.rows === "string") {
      const pose = fields(spec.poses, "poses")[grid.rows];
      grid = Array.isArray(pose) ? { rows: pose } : fields(pose, "pose");
    }
    const rows = grid.segments ?? grid.rows;
    check(Array.isArray(rows) && rows.length && rows.length <= LIMIT, "Use 1–256 rows or segments per layer.");
    const symbols = rows.map(row => rowPixels(row, grid.segments !== undefined));
    const span = Math.max(...symbols.map(row => row.length));
    check(span <= LIMIT, "Row too wide.");
    const [x, y] = pair(layer.origin ?? [0, 0], "origin");
    const left = x + integer(current.dx ?? 0, "dx") + integer(change.dx ?? 0, "dx");
    const top = y + integer(current.dy ?? 0, "dy") + integer(change.dy ?? 0, "dy");
    const mirror = flag(change.mirror ?? layer.mirror) !== (flip && flag(layer.mirror_safe ?? true));
    symbols.forEach((row, j) => row.forEach((symbol, i) => {
      if (symbol === "." || symbol === " ") return;
      const px = (flip ? width - left - span : left) + (mirror ? span - 1 - i : i);
      const py = top + j;
      check(px >= 0 && px < width && py >= 0 && py < height, name + " pixel (" + px + "," + py + ") exceeds canvas.");
      pixels[py * width + px] = colorOf(symbol);
    }));
  }
  check(pixels.some(Boolean), "Frame has no visible pixels.");
  const outline = fields(spec.outline ?? {}, "outline");
  const mode = outline.mode ?? "none";
  if (mode !== "none") {
    check(mode === "solid" || mode === "selout", "Use none, solid or selout outline.");
    const base = colorOf(outline.color);
    const map = new Map<number, number>();
    if (mode === "selout") {
      for (const [fill, line] of Object.entries(fields(outline.map, "outline.map"))) map.set(colorOf(fill), colorOf(line));
      check(map.size, "selout needs a color map.");
    }
    const original = pixels.slice();
    original.forEach((pixel, i) => {
      const x = i % width;
      if (pixel) {
        check(x > 0 && x < width - 1 && i >= width && i < width * (height - 1),
          "Outline needs a one-pixel transparent border. Inset visible pixels or use mode none.");
        return;
      }
      let chosen: number | undefined;
      for (const n of [i - width, i + width, i - 1, i + 1]) {
        if (!original[n]) continue;
        const candidate = map.get(original[n]) ?? base;
        if (chosen === undefined || brightness(candidate) < brightness(chosen)) chosen = candidate;
      }
      if (chosen !== undefined) pixels[i] = chosen;
    });
  }
  const bytes = new Uint8Array(pixels.byteLength);
  const view = new DataView(bytes.buffer);
  pixels.forEach((pixel, i) => view.setUint32(4 * i, pixel));
  return { width, height, bytes: encodePng(width, height, bytes, 4) };
}
