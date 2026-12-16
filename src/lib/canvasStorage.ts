import { invoke } from "@tauri-apps/api/core";
import type { CanvasAssetKind, CanvasAssetMeta, CanvasBoard } from "./canvasBoard";
import { webFetch } from "./ipc";
import type { StructureSnapshot } from "./canvasStructure";
import type { ImpactSnapshot } from "./canvasImpact";

function workspaceScan<T>(command: string) {
  const active = new Map<string, Promise<T>>();
  return (workspace: string, path: string) => {
    const key = JSON.stringify([workspace, path]);
    const running = active.get(key);
    if (running) return running;
    const scan = invoke<T>(command, { workspace, path }).finally(() => active.delete(key));
    active.set(key, scan);
    return scan;
  };
}

export const scanCanvasDependencies = workspaceScan<ImpactSnapshot>("canvas_dependency_graph");
export const scanCanvasStructure = workspaceScan<StructureSnapshot>("canvas_code_structure");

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
