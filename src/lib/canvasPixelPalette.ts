// Learn the palette from the original so that mixed boundary colours created
// by reduction cannot displace highlights. Assign it only to the final grid.
type RGB = [number, number, number];
interface Sample { rgb: RGB; weight: number }
const channels = [0, 1, 2] as const;
const importance = [0.30, 0.59, 0.11];

function bin(r: number, g: number, b: number) {
  return ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
}

function histogram(data: Uint8ClampedArray) {
  const bins: (Sample | undefined)[] = new Array(1 << 15);
  const samples: Sample[] = [];
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const key = bin(r, g, b);
    let sample = bins[key];
    if (!sample) {
      sample = bins[key] = { rgb: [0, 0, 0], weight: 0 };
      samples.push(sample);
    }
    sample.weight++;
    sample.rgb[0] += r;
    sample.rgb[1] += g;
    sample.rgb[2] += b;
  }
  for (const sample of samples) {
    for (const c of channels) sample.rgb[c] /= sample.weight;
    // Give small high-contrast details a chance alongside large flat fills.
    sample.weight = sample.weight ** 0.75;
  }
  return samples;
}

function colorBox(samples: Sample[]) {
  const mean: RGB = [0, 0, 0], sums: RGB = [0, 0, 0];
  let weight = 0;
  for (const sample of samples) {
    weight += sample.weight;
    for (const c of channels) {
      mean[c] += sample.rgb[c] * sample.weight;
      sums[c] += sample.rgb[c] * sample.rgb[c] * sample.weight;
    }
  }
  let axis = 0, error = 0;
  for (const c of channels) {
    const variance = (sums[c] - mean[c] * mean[c] / weight) * importance[c];
    if (variance > error) { axis = c; error = variance; }
    mean[c] = Math.round(mean[c] / weight);
  }
  return { samples, mean, weight, axis, error: samples.length > 1 ? error : 0 };
}

// In the most variable channel, split at the threshold with the greatest
// between-class variance. This can isolate rare colours like eye glints.
function palette(samples: Sample[], limit: number) {
  const boxes = [colorBox(samples)];
  while (boxes.length < limit) {
    let index = 0;
    for (let i = 1; i < boxes.length; i++) if (boxes[i].error > boxes[index].error) index = i;
    const { samples: group, weight, axis, error } = boxes[index];
    if (error <= 0) break;
    group.sort((a, b) => a.rgb[axis] - b.rgb[axis]);
    const sum = group.reduce((total, s) => total + s.rgb[axis] * s.weight, 0);
    let split = 1, mass = 0, left = 0, best = 0;
    for (let i = 1; i < group.length; i++) {
      const sample = group[i - 1];
      mass += sample.weight;
      left += sample.rgb[axis] * sample.weight;
      if (sample.rgb[axis] === group[i].rgb[axis]) continue;
      const score = left * left / mass + (sum - left) ** 2 / (weight - mass);
      if (score > best) { best = score; split = i; }
    }
    boxes[index] = colorBox(group.slice(0, split));
    boxes.push(colorBox(group.slice(split)));
  }
  return boxes.map(box => box.mean);
}

function nearest(colors: RGB[], r: number, g: number, b: number) {
  let index = 0, min = Infinity;
  for (let i = 0; i < colors.length; i++) {
    const c = colors[i];
    const d = (c[0] - r) ** 2 * importance[0] + (c[1] - g) ** 2 * importance[1] + (c[2] - b) ** 2 * importance[2];
    if (d < min) { min = d; index = i; }
  }
  return index;
}

/** Quantize only the hidden repair. Respect the exact source palette when it
 * is indexed, and keep unrestricted colour for a true-colour grid. */
export function matchSpritePalette(data: Uint8ClampedArray, source: Uint8ClampedArray, mask: Uint8Array) {
  const exact = new Set<number>();
  for (let i = 0; i < source.length && exact.size <= 256; i += 4) {
    if (source[i+3]) exact.add((source[i] << 16) | (source[i+1] << 8) | source[i+2]);
  }
  const colors = exact.size <= 256 ? Array.from(exact, (c): RGB => [c >> 16, (c >> 8) & 255, c & 255]) : [];
  for (let p=0; p<mask.length; p++) {
    if (!mask[p]) continue;
    const i = 4*p;
    data[i+3] = data[i+3] >= 128 ? 255 : 0;
    if (data[i+3] && colors.length) data.set(colors[nearest(colors,data[i],data[i+1],data[i+2])],i);
  }
}

/** In-place, only on the newly allocated grid. Transparent pixels never acquire colour or transmit error. */
export function limitPixelColors(data: Uint8ClampedArray, width: number, limit: number, dither: boolean, source: Uint8ClampedArray) {
  if (!limit) return;
  const exact = new Set<number>();
  for (let i = 0; i < data.length && exact.size <= limit; i += 4) {
    if (data[i + 3]) exact.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
  }
  if (exact.size <= limit) return;
  const samples = histogram(source);
  const colors = palette(samples.length ? samples : histogram(data), limit);
  const lookup = new Int16Array(1 << 15).fill(-1);
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    const key = bin(data[i], data[i + 1], data[i + 2]);
    if (lookup[key] < 0) lookup[key] = nearest(colors, data[i], data[i + 1], data[i + 2]);
    const color = colors[lookup[key]];
    if (dither) {
      // Floyd-Steinberg diffusion. Stop at row and silhouette boundaries.
      const x = i / 4 % width;
      const next = i + 4 * width;
      for (const c of channels) {
        const error = (data[i + c] - color[c]) / 16;
        if (x + 1 < width && data[i + 7]) data[i + 4 + c] += error * 7;
        if (next >= data.length) continue;
        if (x > 0 && data[next - 1]) data[next - 4 + c] += error * 3;
        if (data[next + 3]) data[next + c] += error * 5;
        if (x + 1 < width && data[next + 7]) data[next + 4 + c] += error;
      }
    }
    data[i] = color[0];
    data[i + 1] = color[1];
    data[i + 2] = color[2];
  }
}
