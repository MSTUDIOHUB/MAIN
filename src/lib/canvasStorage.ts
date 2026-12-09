import { invoke } from "@tauri-apps/api/core";
import type { CanvasBoard } from "./canvasBoard";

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
