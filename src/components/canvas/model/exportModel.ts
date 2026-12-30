import { invoke, isTauri } from "@tauri-apps/api/core";
import type { ModelFormat } from "../../../lib/scultaEngine";

export async function saveModelFile(format: ModelFormat, title: string, bytes: Uint8Array<ArrayBuffer>) {
  if (format === "godot") {
    format = "glb";
    title = "Godot-" + title;
  }
  const safe = title.normalize("NFC").replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
  const name = Array.from(safe).slice(0, 48).join("") || "model";
  if (isTauri()) {
    return await invoke<string | null>("export_canvas_model", bytes,
      { headers: { "x-model-format": format, "x-model-name": encodeURIComponent(name) } });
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
