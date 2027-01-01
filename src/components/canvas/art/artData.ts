import { ingestCanvasImagePng, readCanvasImage } from "../../../lib/canvasStorage";
import type { ArtInput } from "../../../lib/canvasArtwork";
import { type Picture, maxImageBytes } from "../../../lib/canvasImageData";
import { loadCachedAssetContent } from "../AssetNodeCard";
export * from "../../../lib/canvasImageData";

export async function readPicture(node: ArtInput, workspace: string, master = false) {
  if (node.kind === "file") return readCanvasImage(workspace, node.path);
  const source = master && node.artwork?.masterId || node.assetId;
  const url = (await loadCachedAssetContent(source)).dataUrl;
  if (!url) throw Error("Canvas image unavailable");
  return url;
}

export function fromFile(file: File): Promise<string> {
  if (file.size > maxImageBytes) throw Error("16 MB max");
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(file);
  });
}

export function storePicture(image: Picture, title: string) {
  return ingestCanvasImagePng(title + ".png", image.url);
}
