import { renderImageAttachment } from "../../lib/chat/renderImage";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import type { RuntimeV2Command } from "../../lib/runtime/contracts";
import { imageSource } from "./executionImageSource";

export async function executeImageAttachment(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command,
    tool: string, args: Record<string, unknown>, signal: AbortSignal, progress?: (step: number, total: number) => void) {
  const result = await renderImageAttachment(tool, args, ports.get().config, signal, ref => imageSource(ports, ref), progress);
  signal.throwIfAborted();
  // The image is offered once to the current model via the normal vision
  // transport. It is not a workspace inspection, screenshot or review verdict.
  ports.live.validationVisualCapture = {
    command: { run: command.run, idempotencyKey: command.idempotencyKey },
    sourceTool: "chat_image", screenshotPath: result.artifact.name, imageDataUrl: result.preview,
  };
  return result;
}
