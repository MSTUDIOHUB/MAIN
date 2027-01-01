import type { ChatArtifact } from "../chatArtifact";
import { readCanvasAssetContent } from "../canvasStorage";
import { sha256BytesHex } from "../sha256";
import { snapshotBytes } from "./snapshot";

/** Never silently export the thumbnail when the local original is gone. */
export async function originalImage(attachment: ChatArtifact) {
  if (!attachment.assetId) return attachment.dataUrl;
  const asset = await readCanvasAssetContent(attachment.assetId);
  if (asset.assetId === attachment.assetId && asset.mime === "image/png" && asset.dataUrl?.startsWith("data:image/png;base64,")) {
    const bytes = snapshotBytes(asset.dataUrl);
    if (bytes.length === attachment.byteLength && sha256BytesHex(bytes) === attachment.assetId) return asset.dataUrl;
  }
  throw Error("Original image missing or changed");
}
