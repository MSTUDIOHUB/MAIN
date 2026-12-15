import { invoke } from "@tauri-apps/api/core";
import type { CanvasAssetKind, CanvasAssetMeta, CanvasBoard } from "./canvasBoard";
import { webFetch } from "./ipc";
import type { ImpactSnapshot } from "./canvasImpact";

const activeScans = new Map<string, Promise<ImpactSnapshot>>();

export function scanCanvasDependencies(workspace: string, path: string): Promise<ImpactSnapshot> {
  const key = JSON.stringify([workspace, path]);
  const running = activeScans.get(key);
  if (running) return running;
  const scan = invoke<ImpactSnapshot>("canvas_dependency_graph", { workspace, path }).finally(() => activeScans.delete(key));
  activeScans.set(key, scan);
  return scan;
}

export interface StoredCanvasBoard {
  revision: number;
  board: CanvasBoard;
}

export function loadCanvasBoard(scope: string): Promise<StoredCanvasBoard | null> {
  return invoke("load_canvas_board", { scope });
}

export function saveCanvasBoard(scope: string, expectedRevision: number, board: CanvasBoard): Promise<number> {
  return invoke("save_canvas_board", { scope, expectedRevision, board });
}

export function readCanvasImage(scope: string, path: string): Promise<string> {
  return invoke("read_canvas_image", { scope, path });
}

export interface CanvasAssetContent {
  assetId: string;
  assetKind: CanvasAssetKind;
  mime: string;
  dataUrl?: string | null;
  text?: string | null;
  truncated: boolean;
}

export function ingestCanvasAssetFile(sourcePath: string): Promise<CanvasAssetMeta> {
  return invoke("ingest_canvas_asset_file", { sourcePath });
}

export function ingestCanvasAssetBytes(fileName: string, mime: string | null, bytes: number[]): Promise<CanvasAssetMeta> {
  return invoke("ingest_canvas_asset_bytes", { fileName, mime, bytes });
}

export function readCanvasAssetContent(assetId: string): Promise<CanvasAssetContent> {
  return invoke("read_canvas_asset_content", { assetId });
}

export function promoteCanvasAssetToWorkspace(
  assetId: string,
  workspace: string,
  relativePath: string,
  overwrite?: boolean,
): Promise<string> {
  return invoke("promote_canvas_asset_to_workspace", { assetId, workspace, relativePath, overwrite });
}

export async function fetchCanvasWebPage(url: string): Promise<{ title: string; markdown: string; finalUrl: string }> {
  const response = await webFetch(url, 32000);
  return { title: response.title, markdown: response.content, finalUrl: response.finalUrl || response.url };
}
