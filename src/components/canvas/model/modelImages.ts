import { useEffect, useMemo, useState } from "react";
import type { CanvasBoard, CanvasAssetNode, CanvasFileNode } from "../../../lib/canvasBoard";
import { isHouseView, isModelImage } from "../../../lib/canvasModelNodes";
import { traceResolution, type TraceImage, type TraceImages } from "../../../lib/canvasModelTrace";
import { readCanvasImage } from "../../../lib/canvasStorage";
import { loadCachedAssetContent } from "../AssetNodeCard";

export type ModelImage = CanvasAssetNode | CanvasFileNode;

export async function imageSource(node: ModelImage, workspace: string) {
  const src = node.kind === "asset" ? (await loadCachedAssetContent(node.assetId)).dataUrl :
    workspace && await readCanvasImage(workspace, node.path);
  if (!src || !/^data:image\/(png|jpe?g|webp);base64,/i.test(src)) throw new Error("PNG / JPEG / WebP");
  return src;
}

async function decodeImage(url: string, maxSize: number) {
  const image = new Image();
  image.src = url;
  await image.decode();
  const w = image.naturalWidth, h = image.naturalHeight;
  if (!w || !h || w * h > 48_000_000) throw new Error("Image size");
  const factor = Math.min(1, maxSize / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * factor));
  canvas.height = Math.max(1, Math.round(h * factor));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("2D canvas");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return { ctx, canvas };
}

// Strip metadata and never pass a local filename, workspace or original path to a provider.
export async function visionInput(url: string) {
  const { canvas } = await decodeImage(url, 1024);
  return canvas.toDataURL("image/png");
}

let photoRevision = 0;
export async function photoRaster(url: string): Promise<NonNullable<TraceImage["photo"]>> {
  const { ctx, canvas: { width, height } } = await decodeImage(url, 1024);
  return { width, height, data: ctx.getImageData(0, 0, width, height).data, revision: ++photoRevision };
}

export async function rasterize(url: string): Promise<TraceImage> {
  const { ctx, canvas } = await decodeImage(url, traceResolution);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

export function useTraceImages(board: CanvasBoard, workspace: string, zh: boolean): TraceImages {
  const key = useMemo(() => {
    const ids = new Set(board.edges.filter(e => e.targetHandle === "image").map(e => e.source));
    const houses = new Set(board.nodes.filter(node => node.kind === "model3d" && node.op === "elevations").map(node => node.id));
    const photos = new Set(board.edges.filter(e => houses.has(e.target) && isHouseView(e.targetHandle)).map(e => e.source));
    for (const id of photos) ids.add(id);
    if (!ids.size) return "";
    return JSON.stringify(board.nodes.filter(isModelImage).filter(n => ids.has(n.id))
      .map(n => [n.id, photos.has(n.id), n.kind === "file" ? n.path : n.assetId]));
  }, [board.nodes, board.edges]);
  const identity = JSON.stringify([key, workspace, zh]);
  const empty = useMemo<TraceImages>(() => new Map(), []);
  const [state, setImages] = useState<{ identity: string; images: TraceImages }>();
  useEffect(() => {
    if (!key) {
      setImages(undefined);
      return;
    }
    let stale = false;
    const ids = new Map<string, boolean>(JSON.parse(key));
    const inputs = board.nodes.filter(isModelImage).filter(n => ids.has(n.id));
    setImages(undefined);
    void (async () => {
      for (const source of inputs) {
        let image: TraceImage | string;
        try {
          const url = await imageSource(source, workspace);
          const mask = await rasterize(url);
          image = ids.get(source.id) ? { width: mask.width, height: mask.height, data: mask.data, photo: await photoRaster(url) } : mask;
        }
        catch { image = zh ? "无法读取图片，请重新连接 PNG 或 JPEG。" : "Cannot read image. Reconnect a PNG or JPEG."; }
        if (stale) return;
        setImages(current => ({ identity, images: new Map(current?.identity === identity ? current.images : empty).set(source.id, image) }));
      }
    })();
    return () => { stale = true; };
    // Only a change of the connected image set should cause decoding.
  }, [key, workspace, zh]);
  return state?.identity === identity ? state.images : empty;
}
