import { houseViews, type HouseView, type ModelNode, type ViewAlignment, type ViewCorners } from "./canvasModelNodes";
import type { TraceImage, TraceImages } from "./canvasModelTrace";

export const fullView: ViewCorners = [0, 0, 1, 0, 1, 1, 0, 1];
export const viewNames = {
  front: { zh: "正面", en: "Front" }, right: { zh: "右侧", en: "Right" },
  back: { zh: "背面", en: "Back" }, left: { zh: "左侧", en: "Left" },
  overhead: { zh: "屋顶俯视", en: "Roof plan" },
};

export interface HouseProjection {
  faces: Partial<Record<HouseView, { corners: ViewCorners; pixels: NonNullable<TraceImage["photo"]> }>>;
  key: string; color: string;
}

/** Normalized clockwise corners in image coordinates, starting at the upper left.
 * Reject bow ties and collapsed sides before evaluating a homography. */
export function validCorners(points: readonly number[]) {
  if (points.length !== 8 || !points.every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return false;
  for (let i = 0; i < 8; i += 2) {
    const a = (i + 2) % 8, b = (i + 4) % 8;
    if ((points[a] - points[i]) * (points[b + 1] - points[i + 1])
      - (points[a + 1] - points[i + 1]) * (points[b] - points[i]) <= .0001) return false;
  }
  return true;
}

/** A unit square mapped into the chosen quadrilateral, including perspective. */
export function viewTransform([x0,y0,x1,y1,x2,y2,x3,y3]: ViewCorners) {
  const a = x1 - x2, b = x3 - x2, c = x0 - x1 + x2 - x3;
  const d = y1 - y2, e = y3 - y2, f = y0 - y1 + y2 - y3;
  const det = a * e - b * d;
  const g = (c * e - b * f) / det, h = (a * f - c * d) / det;
  return [x1 - x0 + g * x1, x3 - x0 + h * x3, x0,
    y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h];
}

/** Scale estimate for nearly frontal views. Unknown camera intrinsics make
 * these ratios approximate. Manual measurements always take precedence. */
export function estimateHouse(width: number, images: Partial<Record<HouseView, { width: number; height: number }>>,
  alignment: ViewAlignment) {
  function ratio(view: HouseView) {
    const image = images[view];
    if (!image) return;
    const p = alignment[view] ?? fullView;
    const edge = (a: number, b: number) => Math.hypot((p[a] - p[b]) * image.width, (p[a + 1] - p[b + 1]) * image.height);
    return (edge(0, 2) + edge(4, 6)) / (edge(2, 4) + edge(6, 0));
  }
  const mean = (a?: number, b?: number) => a && b ? (a + b) / 2 : a || b;
  const face = mean(ratio("front"), ratio("back"));
  const side = mean(ratio("right"), ratio("left"));
  const height = face ? width / face : 3200;
  return { wallHeight: Math.round(height), buildingDepth: side ? Math.round(height * side) : 5400 };
}

export function houseProjection(node: ModelNode, ports: Partial<Record<HouseView, string>>,
  images: TraceImages | undefined, zh: boolean): HouseProjection {
  if (!ports.front || !ports.back || !(ports.left || ports.right)) throw new Error(zh
    ? "请连接正面、背面和至少一个侧面。" : "Connect front, back and at least one side.");
  const faces: HouseProjection["faces"] = {};
  const key: unknown[] = [node.color];
  for (const view of houseViews) {
    const source = ports[view];
    if (!source) continue;
    const image = images?.get(source);
    const name = viewNames[view][zh ? "zh" : "en"];
    if (typeof image === "string") throw new Error(name + " · " + image);
    if (!image?.photo) throw new Error(zh ? "正在读取" + name + "…" : "Loading " + name + "…");
    const corners = node.alignment?.[view] ?? fullView;
    if (!validCorners(corners)) throw new Error(name + (zh ? " · 请重新对齐四角。" : " · Align the four corners again."));
    faces[view] = { corners, pixels: image.photo };
    key.push([view, source, image.photo.revision, corners]);
  }
  return { faces, key: JSON.stringify(key), color: node.color! };
}
