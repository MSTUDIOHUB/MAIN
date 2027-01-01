import { limitPixelColors } from "./canvasPixelPalette";

export type PixelRaster = { width: number; height: number; data: Uint8ClampedArray };

export interface PixelOptions {
  pixel: boolean;
  /** Final grid height including an optional one-pixel contour. */
  height: number;
  /** Total opaque colour budget including the contour. Zero keeps continuous colour. */
  colors: number;
  style: "detail" | "retro";
  outline: boolean;
  dither: boolean;
  key: "none" | "auto" | "custom";
  keyColor: string;
  tolerance: number;
  trim: boolean;
  cleanIslands?: boolean;
  removeShadows?: boolean;
}

export const DEFAULT_PIXEL_OPTIONS: PixelOptions = {
  pixel: false, height: 256, colors: 32, style: "detail", outline: false, dither: false,
  key: "none", keyColor: "#ff00ff", tolerance: 30, trim: false, cleanIslands: true,
};

/** Accept only the bounded, serializable processing settings used by Canvas. */
export function isPixelOptions(value: unknown): value is PixelOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const p = value as PixelOptions;
  return Object.keys(p).every(k => Object.prototype.hasOwnProperty.call(DEFAULT_PIXEL_OPTIONS, k) || k === "removeShadows") &&
    [p.pixel, p.outline, p.dither, p.trim].every(v => typeof v === "boolean") &&
    [p.cleanIslands, p.removeShadows].every(v => v === undefined || typeof v === "boolean") &&
    (p.style === "detail" || p.style === "retro") && (p.key === "none" || p.key === "auto" || p.key === "custom") &&
    typeof p.keyColor === "string" && /^#[a-f\d]{6}$/i.test(p.keyColor) &&
    Number.isInteger(p.height) && p.height >= 8 && p.height <= 1024 &&
    Number.isInteger(p.colors) && (p.colors === 0 || (p.colors >= 2 && p.colors <= 256)) &&
    Number.isInteger(p.tolerance) && p.tolerance >= 0 && p.tolerance <= 100;
}

type RGB = [number, number, number];
const channels = [0, 1, 2] as const;

function checkSize(width: number, height: number) {
  // Also guard the output: trimming a panoramic source to a single row
  // can give an otherwise ordinary height an unallocatable aspect ratio.
  if (![width, height].every(n => Number.isInteger(n) && n >= 1 && n <= 8192) || width * height > 16 * 1024 * 1024) {
    throw new RangeError("Image exceeds 8192 px per side or 16 MP.");
  }
}

function background({ width, height, data }: PixelRaster, options: PixelOptions) {
  if (options.key === "none") return;
  let selected: RGB | undefined;
  if (options.key === "custom") {
    if (!/^#[0-9a-f]{6}$/i.test(options.keyColor)) throw new RangeError("Expected an RGB hex background colour.");
    const value = parseInt(options.keyColor.slice(1), 16);
    selected = [value >> 16, (value >> 8) & 255, value & 255];
    if (!options.tolerance) return { key: selected, spread: 0 };
  }
  const fallback = selected && { key: selected, spread: 0 };
  // A native alpha channel is already a matte, even with an opaque border.
  // Only a deliberate second key may further reduce its coverage.
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return fallback;
  const border: number[] = [];
  for (let x = 0; x < width; x++) border.push(4 * x, 4 * ((height - 1) * width + x));
  for (let y = 1; y < height - 1; y++) border.push(4 * y * width, 4 * ((y + 1) * width - 1));
  const key: RGB = [0, 0, 0];
  for (const c of channels) key[c] = border.map(i => data[i + c]).sort((a, b) => a - b)[border.length >> 1];
  // Don't guess a key from a busy scene. The median tolerates subjects which
  // extend partly into the border, while the consensus test rejects gradients.
  const radius = Math.min(20, options.tolerance * 2);
  const support = border.filter(i => channels.every(c => Math.abs(data[i + c] - key[c]) <= radius));
  if (support.length < 0.85 * border.length) return fallback;
  // A model can paint a flat screen slightly off the requested RGB. Calibrate
  // against the measured border only when every channel agrees within tolerance.
  if (selected && selected.some((v, c) => Math.abs(v - key[c]) > options.tolerance * 2)) return fallback;
  const errors = support.map(i => Math.hypot(data[i] - key[0], data[i + 1] - key[1], data[i + 2] - key[2]));
  errors.sort((a, b) => a - b);
  return { key, spread: errors[Math.floor(errors.length * 0.9)] };
}

// Flag only saturated fragments of the same hue as the background. A shadow
// on a chroma screen can have the same hue but very different brightness.
function hueMatch(data: Uint8ClampedArray, i: number, hue: RGB, threshold: number) {
  const base = Math.min(data[i], data[i + 1], data[i + 2]);
  const r = data[i] - base, g = data[i + 1] - base, b = data[i + 2] - base;
  const chroma = r * r + g * g + b * b;
  return chroma > 0 && (r * hue[0] + g * hue[1] + b * hue[2]) ** 2 >= threshold * chroma;
}

// A shadow can touch the asset, so it won't qualify as a detached island.
// Extend the outside screen through darker, highly saturated shades only.
// Do not start a flood in enclosed holes or cross neutral/differently colored ink.
function removeScreenShadows({data, width, height}: PixelRaster, mask: Uint8Array,
  hue: RGB, threshold: number, high: number, low: number) {
  const queue = new Uint32Array(mask.length);
  let tail = 0;
  const visit = (p: number) => {
    if (mask[p] === 4) return;
    if (mask[p] !== 0) {
      const i = 4 * p;
      const top = Math.max(data[i], data[i+1], data[i+2]);
      const base = Math.min(data[i], data[i+1], data[i+2]);
      if (top > high || top - base < (high - low) / 3 || base * high > (low + 24) * top ||
        !hueMatch(data, i, hue, threshold)) return;
    }
    mask[p] = 4;
    queue[tail++] = p;
  };
  for (let x = 0; x < width; x++) { visit(x); visit((height - 1) * width + x); }
  for (let y = 1; y < height - 1; y++) { visit(y * width); visit(y * width + width - 1); }
  for (let i = 0; i < tail; i++) {
    const p = queue[i], x = p % width;
    if (x > 0) visit(p - 1);
    if (x + 1 < width) visit(p + 1);
    if (p >= width) visit(p - width);
    if (p + width < mask.length) visit(p + width);
  }
  for (let i = 0; i < tail; i++) mask[queue[i]] = 0;
}

function cleanIslands({ width, height, data }: PixelRaster, labels: Uint8Array, visible: number) {
  // Protect the largest connected shape and any mixed-colour component.
  // 0 denotes background or visited, 1 key-coloured, 2 other foreground.
  const queue = new Uint32Array(visible);
  const erase = (part: Uint32Array) => {
    for (const p of part) data.fill(0, 4 * p, 4 * p + 4);
  };
  let tail = 0, largest = 0, pending: Uint32Array | undefined;
  for (let start = 0; start < labels.length; start++) {
    if (!labels[start]) continue;
    const begin = tail;
    let keyOnly = labels[start] === 1;
    queue[tail++] = start;
    labels[start] = 0;
    for (let k = begin; k < tail; k++) {
      const p = queue[k], x = p % width, y = Math.floor(p / width);
      for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++) {
        for (let col = Math.max(0, x - 1); col <= Math.min(width - 1, x + 1); col++) {
          const q = row * width + col;
          if (!labels[q]) continue;
          if (labels[q] === 2) keyOnly = false;
          labels[q] = 0;
          queue[tail++] = q;
        }
      }
    }
    if (tail - begin > largest) {
      if (pending) erase(pending);
      largest = tail - begin;
      pending = keyOnly ? queue.subarray(begin, tail) : undefined;
    } else if (keyOnly) erase(queue.subarray(begin, tail));
  }
}

// Separate the actual screen from uncertain in-between colours. Only soften
// near-key regions touching a confident background sample. This keeps solid
// interior accents while allowing a matching key inside a hole to show through.
function classify(image: PixelRaster, key: RGB, radius: number, spread: number) {
  const { width, height, data } = image;
  const mask = new Uint8Array(width * height);
  // A perfectly flat screen admits all intermediate coverage levels. With
  // generation noise the measured spread widens this floor up to the user's
  // tolerance so variations of the background do not become opaque islands.
  const outer = radius * radius, inner = Math.min(radius, spread * 8) ** 2;
  let uncertain = 0;
  for (let p = 0; p < mask.length; p++) {
    const i = p * 4;
    if (!data[i + 3]) continue;
    const d = (data[i] - key[0]) ** 2 + (data[i + 1] - key[1]) ** 2 + (data[i + 2] - key[2]) ** 2;
    if (d <= inner) continue;
    if (d > outer) mask[p] = 2;
    else { mask[p] = 1; uncertain++; }
  }
  if (!uncertain) return mask;
  const queue = new Uint32Array(uncertain);
  for (let start = 0; start < mask.length; start++) {
    if (mask[start] !== 1) continue;
    let count = 1, touchesScreen = false;
    queue[0] = start;
    mask[start] = 3;
    for (let k = 0; k < count; k++) {
      const p = queue[k], x = p % width;
      for (const q of [p - width, p + width, x > 0 ? p - 1 : -1, x + 1 < width ? p + 1 : -1]) {
        if (!mask[q]) touchesScreen = true;
        if (mask[q] !== 1) continue;
        mask[q] = 3;
        queue[count++] = q;
      }
    }
    if (!touchesScreen) for (let k = 0; k < count; k++) mask[queue[k]] = 2;
  }
  return mask;
}

function keyFraction(data: Uint8ClampedArray, i: number, key: RGB, strong: number[], weak: number[]) {
  let fraction = strong.length ? 1 : 0;
  for (const a of strong) {
    for (const b of weak) fraction = Math.min(fraction, (data[i + a] - data[i + b]) / (key[a] - key[b]));
  }
  return fraction;
}

// A sample on a soft edge is a mixture of screen and subject. Project its
// colour onto nearby foreground-to-key segments. A good fit yields coverage
// even for light backgrounds and hairlines below the normal colour threshold.
function refineEdge(source: PixelRaster, mask: Uint8Array, i: number, key: RGB, radius: number,
  strong: number[], weak: number[], data: Uint8ClampedArray) {
  const { width, height, data: raw } = source;
  const p = i >> 2, x = p % width, y = Math.floor(p / width);
  const r = raw[i] - key[0], g = raw[i + 1] - key[1], b = raw[i + 2] - key[2];
  const distance = r * r + g * g + b * b;
  const near = mask[p] === 3;
  // A close colour disconnected from every true screen sample belongs to
  // the design. Don't let the wider reflection search key it out again.
  if (!near && distance <= radius * radius) return true;
  // Reflections can extend farther into narrow gaps than the two-pixel
  // interpolation band. Expand the search only for actual key-channel excess.
  const tinted = keyFraction(raw, i, key, strong, weak) > 0;
  const reach = tinted ? Math.max(2, Math.min(12, Math.ceil(Math.min(width, height) / 100))) : 2;
  let edge = false;
  for (let row = Math.max(0, y - reach); row <= Math.min(height - 1, y + reach) && !edge; row++) {
    for (let col = Math.max(0, x - reach); col <= Math.min(width - 1, x + reach); col++) {
      if (mask[row * width + col] !== 2) { edge = true; break; }
    }
  }
  if (!edge) return !near;
  let match = -1, coverage = 1;
  let best = Math.min(radius * radius / 9, distance * 0.08);
  for (let row = Math.max(0, y - 2); row <= Math.min(height - 1, y + 2); row++) {
    for (let col = Math.max(0, x - 2); col <= Math.min(width - 1, x + 2); col++) {
      const q = row * width + col;
      if (mask[q] !== 2 || q === p) continue;
      const j = q * 4;
      const dr = raw[j] - key[0], dg = raw[j + 1] - key[1], db = raw[j + 2] - key[2];
      const span = dr * dr + dg * dg + db * db;
      if (span <= distance || span < 4 * radius * radius) continue;
      const alpha = (r * dr + g * dg + b * db) / span;
      if (alpha <= 0 || alpha > 0.95) continue;
      const error = (r - alpha * dr) ** 2 + (g - alpha * dg) ** 2 + (b - alpha * db) ** 2;
      if (error < best || (error === best && alpha < coverage)) {
        best = error;
        coverage = alpha;
        match = j;
      }
    }
  }
  if (match >= 0) {
    for (const c of channels) data[i + c] = raw[match + c];
  } else if (near) return false;
  // Dark fragments may have no clean foreground sample. Subtract only
  // the common excess in the key's strongest channels next to the screen.
  const fraction = keyFraction(data, i, key, strong, weak);
  if (fraction > 0) {
    const alpha = Math.max(1 / 255, 1 - fraction);
    for (const c of channels) data[i + c] = key[c] + (data[i + c] - key[c]) / alpha;
    coverage *= alpha;
  }
  data[i + 3] *= coverage;
  return data[i + 3] > 0;
}

function matte(source: PixelRaster, image: PixelRaster, key: RGB, spread: number, options: PixelOptions) {
  const { data } = image;
  const radius = 2 * options.tolerance;
  const mask = classify(source, key, radius, spread);
  const high = Math.max(...key), low = Math.min(...key), mid = (high + low) / 2;
  const strong = high - low < 64 ? [] : channels.filter(c => key[c] > mid);
  const weak = channels.filter(c => key[c] <= mid);
  const hue: RGB = [key[0] - low, key[1] - low, key[2] - low];
  const chroma = hue[0] ** 2 + hue[1] ** 2 + hue[2] ** 2;
  const threshold = chroma * Math.cos(options.tolerance * Math.PI / 360) ** 2;
  if (options.removeShadows && radius && strong.length) {
    removeScreenShadows(source, mask, hue, threshold, high, low);
  }
  const labels = options.cleanIslands !== false && strong.length && radius
    ? new Uint8Array(data.length / 4) : undefined;
  let visible = 0, candidates = 0;
  for (let p = 0; p < mask.length; p++) {
    const i = 4 * p;
    if (!mask[p] || (radius && !refineEdge(source, mask, i, key, radius, strong, weak, data))) {
      data[i] = data[i + 1] = data[i + 2] = data[i + 3] = 0;
      continue;
    }
    visible++;
    if (labels) {
      const sameHue = hueMatch(source.data, i, hue, threshold);
      labels[p] = sameHue ? 1 : 2;
      if (sameHue) candidates++;
    }
  }
  if (labels && candidates) cleanIslands(image, labels, visible);
}

function trim({ width, height, data }: PixelRaster, threshold: number): PixelRaster {
  let left = width, right = -1, top = height, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] <= threshold) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = y;
    }
  }
  if (right < 0 || (right - left + 1 === width && bottom - top + 1 === height)) return { width, height, data };
  const stride = (right - left + 1) * 4;
  const cropped = new Uint8ClampedArray(stride * (bottom - top + 1));
  for (let y = top; y <= bottom; y++) {
    const offset = (y * width + left) * 4;
    cropped.set(data.subarray(offset, offset + stride), (y - top) * stride);
  }
  return { width: stride / 4, height: bottom - top + 1, data: cropped };
}

/** Each destination cell integrates the exact source rectangle. Premultiplied
 * area weights exclude hidden RGB and handle non-integer scale ratios. */
function reduce(source: PixelRaster, options: PixelOptions, pad: number): PixelRaster {
  const { data, width, height } = source;
  const rows = options.height - 2 * pad, cols = Math.max(1, Math.round(width * rows / height));
  const outWidth = cols + 2 * pad;
  checkSize(outWidth, options.height);
  const result = new Uint8ClampedArray(4 * outWidth * options.height);
  const detail = options.style === "detail";
  const dx = width / cols, dy = height / rows;
  const minCoverage = 255 * dx * dy * (detail ? 0.38 : 0.5);
  for (let y = 0; y < rows; y++) {
    const top = y * dy, bottom = Math.min(height, (y + 1) * dy);
    for (let x = 0; x < cols; x++) {
      const left = x * dx, right = Math.min(width, (x + 1) * dx);
      const i = ((y + pad) * outWidth + x + pad) * 4;
      const center = (Math.floor((top + bottom) / 2) * width + Math.floor((left + right) / 2)) * 4;
      // Enlarging an existing grid should never interpolate new swatches.
      if (dy <= 1) {
        if (data[center + 3] >= 128) {
          result[i] = data[center];
          result[i + 1] = data[center + 1];
          result[i + 2] = data[center + 2];
          result[i + 3] = 255;
        }
        continue;
      }
      let r = 0, g = 0, b = 0, mass = 0;
      for (let sy = Math.floor(top); sy < bottom; sy++) {
        const overlap = Math.min(sy + 1, bottom) - Math.max(sy, top);
        for (let sx = Math.floor(left); sx < right; sx++) {
          const p = (sy * width + sx) * 4;
          const weight = data[p + 3] * overlap * (Math.min(sx + 1, right) - Math.max(sx, left));
          r += data[p] * weight;
          g += data[p + 1] * weight;
          b += data[p + 2] * weight;
          mass += weight;
        }
      }
      if (mass < minCoverage) continue;
      // Retro mode favours an actual texel over an average at colour boundaries.
      const sample = !detail && data[center + 3] >= 128;
      result[i] = sample ? data[center] : r / mass;
      result[i + 1] = sample ? data[center + 1] : g / mass;
      result[i + 2] = sample ? data[center + 2] : b / mass;
      result[i + 3] = 255;
    }
  }
  return { width: outWidth, height: options.height, data: result };
}

// Compensate for local contrast lost to the area filter before palette
// assignment. Ignore transparent neighbours to avoid dark silhouette halos.
function sharpen({ data, width, height }: PixelRaster) {
  const original = data.slice();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = 4 * (y * width + x);
      if (!data[i + 3]) continue;
      const left = x > 0 && data[i - 1] ? i - 4 : i;
      const right = x + 1 < width && data[i + 7] ? i + 4 : i;
      const up = y > 0 && data[i - width * 4 + 3] ? i - width * 4 : i;
      const down = y + 1 < height && data[i + width * 4 + 3] ? i + width * 4 : i;
      for (const c of channels) {
        const mean = (original[left + c] + original[right + c] + original[up + c] + original[down + c]) / 4;
        data[i + c] += (original[i + c] - mean) * 0.6;
      }
    }
  }
}

function contour({ data, width }: PixelRaster) {
  let darkest = Infinity;
  const ink: RGB = [0, 0, 0];
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    const luminance = 0.30 * data[i] + 0.59 * data[i + 1] + 0.11 * data[i + 2];
    if (luminance >= darkest) continue;
    darkest = luminance;
    for (const c of channels) ink[c] = Math.round(data[i + c] * 0.45);
  }
  // The reducer reserved one transparent pixel per edge. Mark new ink
  // with temporary alpha 1 so it cannot generate another layer of ink.
  const offsets = [-4, 4, -width * 4, width * 4];
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] !== 255) continue;
    for (const offset of offsets) {
      const p = i + offset;
      if (!data[p + 3]) {
        data.set(ink, p);
        data[p + 3] = 1;
      }
    }
  }
  for (let i = 3; i < data.length; i += 4) if (data[i]) data[i] = 255;
}

/** Read from the original on every adjustment. No DOM, model call or mutation of the source. */
export function processPixelArt(input: PixelRaster, options: PixelOptions): PixelRaster {
  return renderPixelArt(input, options).image;
}

function hasClearPixel(data: Uint8ClampedArray) {
  for (let i = 3; i < data.length; i += 4) if (data[i] === 0) return true;
  return false;
}

export function renderPixelArt(input: PixelRaster, options: PixelOptions) {
  checkSize(input.width, input.height);
  if (input.data.length !== input.width * input.height * 4) throw new RangeError("Expected RGBA data.");
  if (!(options.tolerance >= 0 && options.tolerance <= 100)) throw new RangeError("Invalid key tolerance.");
  const screen = background(input, options);
  const source = screen || !options.pixel ? { ...input, data: new Uint8ClampedArray(input.data) } : input;
  if (screen) matte(input, source, screen.key, screen.spread, options);
  // Outlining can add transparent corners even when chroma keying failed.
  const missingMatte = options.key !== "none" && !hasClearPixel(source.data);
  // Skip resampling noise far below binary coverage only when locating the pixel grid.
  const prepared = options.trim ? trim(source, options.pixel ? 16 : 0) : source;
  if (!options.pixel) return { image: prepared, missingMatte };
  if (options.colors !== 0 && (!Number.isInteger(options.colors) || options.colors < 2 || options.colors > 256)) {
    throw new RangeError("Invalid pixel colour budget.");
  }
  if (!Number.isInteger(options.height) || options.height < 1) throw new RangeError("Invalid pixel height.");
  const pad = options.outline && options.height > 2 ? 1 : 0;
  const output = reduce(prepared, options, pad);
  if (options.style === "detail" && prepared.height > options.height) sharpen(output);
  limitPixelColors(output.data, output.width, options.colors ? options.colors - pad : 0, options.dither, prepared.data);
  if (pad) contour(output);
  return { image: output, missingMatte };
}
