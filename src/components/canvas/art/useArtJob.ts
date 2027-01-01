import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { imageRequestError, type ImageRequest } from "../../../lib/canvasArtwork";
import { runCanvasImage } from "../../../lib/canvasImageJob";
import type { Settings } from "./ArtControls";
import type { Picture } from "./artData";

export type Progress = { jobId: string; step: number; total: number };

export function useArtJob(zh: boolean) {
  const [status, setStatus] = useState<Progress>();
  const [canceling, setCanceling] = useState(false);
  const current = useRef<string | undefined>(undefined);
  const starting = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      if (current.current) void invoke("cancel_canvas_image", { jobId: current.current }).catch(() => {});
      current.current = undefined;
    };
  }, []);

  const cancel = async () => {
    const jobId = current.current;
    if (!jobId) return;
    if (starting.current) {
      current.current = undefined;
      setStatus(undefined);
      return;
    }
    setCanceling(true);
    try {
      if (!(await invoke<boolean>("cancel_canvas_image", { jobId })) && current.current === jobId) setCanceling(false);
    } catch (error) {
      setCanceling(false);
      throw error;
    }
  };

  async function run(s: Settings, image?: Picture) {
    if (current.current) return;
    const jobId = crypto.randomUUID();
    const request: ImageRequest = {
      jobId, width: s.width, height: s.height, modelPath: s.modelPath, prompt: s.prompt.trim(),
      steps: s.steps === "" ? null : +s.steps,
      seed: s.seed === "" ? crypto.getRandomValues(new Uint32Array(1))[0] : +s.seed,
      ...(s.mode === "reference" && { sourceDataUrl: image?.url, strength: s.strength }),
    };
    const error = imageRequestError(request, zh);
    if (error) throw Error(error);
    current.current = jobId;
    starting.current = true;
    setStatus({ jobId, step: 0, total: 0 });
    let unlisten: (() => void) | undefined;
    try {
      unlisten = await listen<Progress>("canvas-image-progress", ({ payload }) => {
        if (payload.jobId === jobId && current.current === jobId) setStatus(payload);
      });
      if (!active.current || current.current !== jobId) return;
      starting.current = false;
      const result = await runCanvasImage(request);
      return current.current === jobId && active.current ? result : undefined;
    } finally {
      unlisten?.();
      if (current.current === jobId) {
        current.current = undefined;
        setStatus(undefined);
        setCanceling(false);
      }
    }
  }
  return { run, status, cancel, canceling, active };
}

export function artFailure(error: unknown, zh: boolean) {
  const message = error instanceof Error ? error.message : String(error);
  if (!zh) return message;
  if (message.includes("CANVAS_IMAGE_CANCELED")) return "本次生图已取消。";
  if (message.includes("CANVAS_IMAGE_BUSY") || message.includes("Another local image job is running"))
    return "本机正有任务在生成图片，请稍后再试。";
  if (message.includes("CANVAS_IMAGE_TIMEOUT")) return "等待图片模型超时，已停止本次生成。";
  if (message.includes("CANVAS_IMAGE_RUNTIME")) return "未找到本地 MFLUX 环境，请按本地模型指南安装。";
  if (message.includes("CANVAS_IMAGE_MODEL")) return "无法使用所选模型，请检查本地 MFLUX 目录和下载状态。";
  return message;
}
