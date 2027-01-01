import type { CanvasAssetNode, CanvasBoard, CanvasFileNode } from "./canvasBoard";
import type { PixelOptions } from "./canvasPixelArt";

export type ArtMode = "text" | "reference" | "edit";
export type ArtInput = CanvasAssetNode | CanvasFileNode;

export type RenderInfo = {
  mode: "text" | "reference";
  prompt: string;
  description?: string;
  previousPrompt?: string;
  brief?: import("./canvasArtPrompt").ArtBrief;
  output?: PixelOptions;
  width: number;
  height: number;
  steps: number;
  seed: number;
  model: string;
  strength?: number;
};

/** The source in the immutable Canvas vault survives edits to the presentation PNG.
 * No absolute model paths, base64 image data or executable settings on the board. */
export type Artwork = {
  masterId: string;
  clearPixels?: number;
  missingMatte?: boolean;
  options: PixelOptions;
  width: number;
  height: number;
  render?: RenderInfo;
};

export function isArtInput(node: CanvasBoard["nodes"][number]): node is ArtInput {
  return node.kind === "asset" ? node.assetKind === "image"
    : node.kind === "file" && /\.(png|jpe?g)$/i.test(node.path);
}

export const imageSizes = [
  [1024, 1024], [1024, 768], [768, 1024], [1280, 720], [720, 1280],
] as const;

export type ImageRequest = {
  jobId: string; modelPath: string; prompt: string; width: number; height: number;
  steps: number | null; seed: number; strength?: number; sourceDataUrl?: string;
};
export type ImageResult = Pick<RenderInfo, "width" | "height" | "steps" | "seed" | "model"> & { dataUrl: string };

export function imageRequestError(request: ImageRequest, zh: boolean): string | undefined {
  if (!request.modelPath) return zh ? "请先选择本地图片模型" : "Select a local image model";
  if (!request.prompt.trim()) return zh ? "请描述要生成的画面" : "Describe the image";
  if (![request.width, request.height].every(v => Number.isInteger(v) && v % 16 === 0 && v >= 256 && v <= 1536)) {
    return zh ? "宽高须为 256–1536 之间的 16 的倍数" : "Use multiples of 16 between 256 and 1536";
  }
  if (!Number.isInteger(request.seed) || request.seed < 0 || request.seed > 0xffffffff) {
    return zh ? "种子须为 0–4294967295 的整数" : "Seed must be an integer from 0 to 4294967295";
  }
  if (request.strength !== undefined && !request.sourceDataUrl) return zh ? "请导入或选择参考图" : "Import or select an image";
  const min = request.sourceDataUrl ? 2 : 1;
  if (request.steps !== null && (!Number.isInteger(request.steps) || request.steps < min || request.steps > 60)) {
    return zh ? `推理步数须为 ${min}–60 的整数` : `Steps must be an integer from ${min} to 60`;
  }
  if (request.sourceDataUrl && !(request.strength && request.strength >= .05 && request.strength <= 1)) {
    return zh ? "重绘幅度须为 5%–100%" : "Denoise strength must be 5% to 100%";
  }
}

export function fileStem(name: string): string {
  return name.trim().replace(/\.(png|webp|jpe?g|gif)$/i, "").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").slice(0, 96).trim();
}

export function uniqueImageTitle(name: string, assets: readonly ArtInput[]) {
  const bases = new Set(assets.map(a => fileStem(a.title).toLowerCase()));
  const base = fileStem(name) || "Image";
  let title = base;
  for (let i = 2; bases.has(title.toLowerCase()); i++) title = base.slice(0, 88) + " " + i;
  return title;
}

export function needsProcessing(options: PixelOptions) {
  return options.pixel || options.key !== "none" || options.trim;
}
