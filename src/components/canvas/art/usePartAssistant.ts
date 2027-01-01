import { useEffect, useRef, useState } from "react";
import type { AppConfig } from "../../../lib/appTypes";
import { inspectParts, visionUnavailable, type PartPlan } from "../../../lib/canvasPartVision";
import { mapParts, type PartRegion } from "../../../lib/canvasArtParts";
import { planRegions, prepareUnderpaint, repairPrompt, repairedBody } from "../../../lib/canvasPartRepair";
import type { Settings } from "./ArtControls";
import { repairView, visionView } from "../../../lib/canvasPartImages";
import { artFailure, useArtJob } from "./useArtJob";

export interface PartAssistant {
  config: AppConfig;
  settings: Settings;
  notes: string;
  pixel: boolean;
}

export function autoPartsIssue({ config, settings }: PartAssistant, zh: boolean) {
  return visionUnavailable(config, zh) || (!settings.modelPath.trim()
    ? zh ? "请在文生图或图生图中选择本地图片模型。" : "Select a local image model in Text or Image first."
    : undefined);
}

type AssistantInput = {
  assistant: PartAssistant;
  initial: boolean;
  source?: ImageData;
  zh: boolean;
  receive: (regions: PartRegion[]) => void;
  onError: (error: string) => void;
  onSuccess: () => void;
};

export function usePartAssistant({ assistant, initial, source, zh, receive, onError, onSuccess }: AssistantInput) {
  const { config, settings, pixel, notes } = assistant;
  const task = useArtJob(zh);
  const controller = useRef<AbortController | null>(null);
  const started = useRef(false);
  const [stage, setStage] = useState<"vision" | "paint" | "stopping">();
  const [plan, setPlan] = useState<PartPlan>();
  const [repair, setRepair] = useState<ReturnType<typeof repairedBody>>();
  const [strength, setStrength] = useState(.42);
  const [reach, setReach] = useState(1);
  const activeModel = [config.activeProfile, config.local?.endpoint, config.local?.provider, config.local?.model, settings.modelPath];
  const clear = () => setRepair(undefined);

  function stop() {
    if (!controller.current) return;
    controller.current.abort();
    setStage("stopping");
    void task.cancel().catch(e => { if (task.active.current) onError(artFailure(e, zh)); });
  }

  async function run(adjusted?: PartRegion[], snap = true) {
    if (!source || controller.current) return;
    const request = new AbortController();
    const { signal } = request;
    controller.current = request;
    onError("");
    try {
      const unavailable = autoPartsIssue(assistant, zh);
      if (unavailable) throw Error(unavailable);
      const raw = mapParts(source, []);
      if (raw.issue) throw Error(zh ? "请先准备带有透明背景的素材。" : "Prepare an image with a transparent background first.");
      let current = plan, regions = adjusted;
      if (!current || !regions) {
        setStage("vision");
        current = await inspectParts(config, visionView(source), notes, signal, zh);
        signal.throwIfAborted();
        regions = planRegions(current, source.width, source.height);
        setPlan(current);
        receive(regions);
      }
      const map = mapParts(source, regions, snap);
      if (map.issue) return; // Editor highlights the exact problem and keeps the proposal editable.
      setStage("paint");
      const under = prepareUnderpaint(source, map, reach);
      if (!under.count) throw Error(zh ? "选区与本体没有可补画的遮挡接缝，可直接保存分件。" :
        "No covered joint touches the body. You can save the parts directly.");
      const view = repairView(under.guide, under.background, pixel);
      const { width, height } = view.picture;
      const prompt = repairPrompt(current, under.background, regions);
      signal.throwIfAborted();
      const result = await task.run({ ...settings, mode: "reference", width, height, strength, prompt }, view.picture);
      signal.throwIfAborted();
      if (!result) return;
      const generated = await view.read(result.dataUrl);
      signal.throwIfAborted();
      const filled = repairedBody(source, map, under, generated, pixel);
      if (!filled.count) throw Error(zh ? "补画区域为空，请调整选区或重绘幅度。" : "Empty repair. Adjust selections or redraw strength.");
      setRepair(filled);
      onSuccess();
    } catch (error) {
      if (task.active.current && !signal.aborted) onError(artFailure(error, zh));
    } finally {
      if (controller.current === request) {
        controller.current = null;
        if (task.active.current) setStage(undefined);
      }
    }
  }
  useEffect(() => {
    if (initial && source && !started.current) {
      started.current = true;
      void run();
    }
  }, [initial, source]);
  useEffect(() => () => {
    controller.current?.abort();
    if (task.active.current) void task.cancel().catch(() => {});
  }, activeModel);
  return { run, stop, stage, status: task.status, clear, plan, repair, strength, setStrength, reach, setReach };
}
