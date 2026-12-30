import { invoke, isTauri } from "@tauri-apps/api/core";
import type { ChatArtifact } from "../chatArtifact";
import { parseCsvToTableData, parseJsonToTableData } from "../canvasTable";
import type { CanvasAnswer } from "../canvasAnswer";

// The same identity is stored in Canvas drafts, including those saved before reopening MAIN.
export const CHAT_ATTACHMENT_PREFIX = "attachment-";

export function snapshotBytes(dataUrl: string) {
  const encoded = dataUrl.slice(dataUrl.indexOf(",") + 1);
  return Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
}

/** The renderer gets no write handle. The OS dialog owns the only destination. */
export async function downloadSnapshot(filename: string, bytes: Uint8Array<ArrayBuffer>) {
  const suffix = filename.lastIndexOf(".");
  const ext = filename.slice(suffix + 1).toLowerCase();
  const stem = filename.slice(0, suffix).normalize("NFC").replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
  const name = Array.from(stem).slice(0, 48).join("") || "output";
  const format = /^(?:png|jpe?g|webp|txt|md|json|csv|tsv|sql|svg)$/.test(ext) ? ext : "txt";
  if (isTauri()) {
    return invoke<string | null>("export_chat_snapshot", bytes, {
      headers: { "x-snapshot-name": encodeURIComponent(name), "x-snapshot-format": format },
    });
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.download = name + "." + format;
  link.href = url;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return link.download;
}

export function artifactAnswer(artifact: ChatArtifact, id: string): CanvasAnswer {
  const title = artifact.name;
  if (artifact.mimeType === "text/csv" || artifact.mimeType === "application/json") {
    try {
      const text = new TextDecoder().decode(snapshotBytes(artifact.dataUrl));
      const table = artifact.mimeType === "text/csv" ? parseCsvToTableData(text) : parseJsonToTableData(text);
      return { view: "table", id, title, columns: table.columns.map(c => c.name),
        rows: table.rows.map(row => table.columns.map(c => row.cells[c.id] ?? "")) };
    } catch { /* Preserve malformed or non-tabular data as text. */ }
  }
  return { view: "attachment", id, title, artifact };
}
