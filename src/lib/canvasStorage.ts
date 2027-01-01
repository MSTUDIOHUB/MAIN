import { invoke } from "@tauri-apps/api/core";
import type { CanvasAssetKind, CanvasAssetMeta, CanvasBoard } from "./canvasBoard";
import { webFetch } from "./ipc";
import type { StructureDomain, StructureSnapshot } from "./canvasStructure";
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

const activeStructureScans = new Map<string, Promise<StructureSnapshot>>();
export function scanCanvasStructure(workspace: string, path: string, domain?: StructureDomain): Promise<StructureSnapshot> {
  const key = JSON.stringify([workspace, path, domain ?? ""]);
  const running = activeStructureScans.get(key);
  if (running) return running;
  const scan = invoke<StructureSnapshot>("canvas_code_structure", {
    workspace,
    path,
    ...(domain ? { domain } : {}),
  }).finally(() => activeStructureScans.delete(key));
  activeStructureScans.set(key, scan);
  return scan;
}

export const scanCanvasDependencies = workspaceScan<ImpactSnapshot>("canvas_dependency_graph");

export interface CanvasBoardMeta {
  id: string;
  name: string;
  /** Present only for a private editing draft of an answer block. */
  origin: string | null;
}

export interface StoredCanvasBoard extends CanvasBoardMeta {
  revision: number;
  board: CanvasBoard;
}

// Only announce committed external edits. The desktop library can then
// refresh a clean document without changing the selected board.
type SavedListener = (scope: string, saved: StoredCanvasBoard) => void;
const remoteSaves = new Set<SavedListener>();
export function observeRemoteCanvasSaves(listener: SavedListener) {
  remoteSaves.add(listener);
  return () => { remoteSaves.delete(listener); };
}
export function notifyRemoteCanvasSave(scope: string, saved: StoredCanvasBoard) {
  remoteSaves.forEach(listener => listener(scope, saved));
}

export function listCanvasBoards(scope: string): Promise<CanvasBoardMeta[]> {
  return invoke("list_canvas_boards", { scope });
}

export function loadCanvasBoard(scope: string, boardId: string): Promise<StoredCanvasBoard | null> {
  return invoke("load_canvas_board", { scope, boardId });
}

export function saveCanvasBoard(scope: string, meta: CanvasBoardMeta, expectedRevision: number, board: CanvasBoard): Promise<number> {
  return invoke("save_canvas_board", { scope, meta, expectedRevision, board });
}

export function deleteCanvasBoard(scope: string, boardId: string, expectedRevision: number): Promise<void> {
  return invoke("delete_canvas_board", { scope, boardId, expectedRevision });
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

export function ingestCanvasImagePng(fileName: string, dataUrl: string): Promise<CanvasAssetMeta> {
  return invoke("ingest_canvas_image_png", { fileName, dataUrl });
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
