import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { imageRequestError, type ImageRequest, type ImageResult } from "./canvasArtwork";

/** Shared IPC boundary. Cancel only the lease owned by this invocation. */
export async function runCanvasImage(request: ImageRequest, signal?: AbortSignal,
    progress?: (step: number, total: number) => void): Promise<ImageResult> {
  signal?.throwIfAborted();
  const error = imageRequestError(request, false);
  if (error) throw Error(error);
  const unlisten = progress ? await listen<{ jobId: string; step: number; total: number }>("canvas-image-progress", ({ payload }) => {
    if (payload.jobId === request.jobId && !signal?.aborted) progress(payload.step, payload.total);
  }).catch(() => undefined) : undefined;
  const cancel = () => { void invoke("cancel_canvas_image", { jobId: request.jobId }).catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    const result = await invoke<ImageResult>("generate_canvas_image", { request });
    signal?.throwIfAborted();
    return result;
  } finally {
    signal?.removeEventListener("abort", cancel);
    unlisten?.();
  }
}
