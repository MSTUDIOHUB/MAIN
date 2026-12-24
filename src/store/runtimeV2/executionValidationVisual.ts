import { readWorkspaceImage } from "../../lib/ipc";
import { isProviderImageContentCompatibilityErrorMessage, type CompatibilityMessage } from "../../lib/providerCompatibility";
import { runtimeV2WorkspaceChangeReceipts, type RuntimeV2Command, type TurnAggregateV1 } from "../../lib/runtime-v2";
import {
  resolveTurnVisualPayloadBinding,
  resolveVisualContextDeliveryStateFromReceipt,
  type VisualTransportReceipt,
  type VisualTransportRequestBinding,
} from "../../lib/visualContext";
import { aggregateForCurrentTurn } from "./executionAggregate";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { runtimeV2GameViewRequestContext, withRuntimeV2GameViewFallback } from "./executionUnityGameView";

const ALLOWED_SCREENSHOT_PATH_RE = /^\.MAIN\/(?:browser-validation|desktop-validation)\/[A-Za-z0-9._-]+\.png$/;
const MAX_VISUAL_DATA_URL_CHARS = 7_000_000;
const VALIDATION_VISUAL_TOOLS = new Set(["browser_evaluate", "computer_use"]);

export interface RuntimeV2ValidationVisualCapture {
  readonly command: Pick<RuntimeV2Command, "run" | "idempotencyKey">;
  readonly sourceTool: "browser_evaluate" | "computer_use";
  readonly screenshotPath: string;
  readonly imageDataUrl: string;
  sent?: true;
}

function normalizeScreenshotRelativePath(rawPath: string, workspace: string): string | null {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) return null;
  let relative = trimmed;
  const normalizedWorkspace = workspace.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalizedWorkspace && trimmed.startsWith(`${normalizedWorkspace}/`)) {
    relative = trimmed.slice(normalizedWorkspace.length + 1);
  }
  relative = relative.replace(/^\.\//, "");
  if (!ALLOWED_SCREENSHOT_PATH_RE.test(relative) || relative.includes("..")) {
    return null;
  }
  return relative;
}

/**
 * Load a bounded PNG screenshot produced by `browser_evaluate` or
 * `computer_use` into process-local live state only. Screenshots are never
 * written into checkpoints, `live.messages`, durable receipts, or debug logs.
 */
export async function captureRuntimeV2ValidationVisual(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  toolName: string,
  output: unknown,
  signal: AbortSignal,
): Promise<boolean> {
  if (toolName !== "browser_evaluate" && toolName !== "computer_use") return false;
  const workspace = ports.context.runWorkspace;
  if (!workspace || !output || typeof output !== "object" || Array.isArray(output)) return false;
  const rawScreenshotPath = (output as Record<string, unknown>).screenshotPath;
  if (typeof rawScreenshotPath !== "string") return false;
  const screenshotPath = normalizeScreenshotRelativePath(rawScreenshotPath, workspace);
  if (!screenshotPath) return false;

  ports.live.validationVisualCapture = undefined;
  let imageDataUrl: string;
  try {
    imageDataUrl = await readWorkspaceImage(screenshotPath, workspace);
  } catch {
    return false;
  }
  signal.throwIfAborted();
  if (
    typeof imageDataUrl !== "string" ||
    !imageDataUrl.startsWith("data:image/png;base64,") ||
    imageDataUrl.length > MAX_VISUAL_DATA_URL_CHARS
  ) {
    return false;
  }
  ports.live.validationVisualCapture = {
    command: { run: command.run, idempotencyKey: command.idempotencyKey },
    sourceTool: toolName,
    screenshotPath,
    imageDataUrl,
  };
  return true;
}

function runtimeV2ValidationVisualReceipt(
  aggregate: TurnAggregateV1 | null | undefined,
  run: RuntimeV2Command["run"],
  capture: RuntimeV2ValidationVisualCapture | undefined,
) {
  if (
    !aggregate ||
    !capture ||
    run.runId !== capture.command.run.runId ||
    run.turnId !== capture.command.run.turnId ||
    run.sessionKey !== capture.command.run.sessionKey ||
    run.sessionEpoch !== capture.command.run.sessionEpoch ||
    run.attemptId !== capture.command.run.attemptId
  ) {
    return undefined;
  }
  return aggregate.events.find(
    (event) =>
      (event.type === "tool.completed" || event.type === "validation.completed") &&
      event.run.runId === run.runId &&
      event.idempotencyKey === capture.command.idempotencyKey,
  );
}

export function runtimeV2ValidationVisualMessage(
  aggregate: TurnAggregateV1 | null | undefined,
  run: RuntimeV2Command["run"],
  capture: RuntimeV2ValidationVisualCapture | undefined,
): CompatibilityMessage | undefined {
  const receipt = runtimeV2ValidationVisualReceipt(aggregate, run, capture);
  if (!aggregate || !capture || !receipt) return undefined;
  if (runtimeV2WorkspaceChangeReceipts(aggregate).some((change) => change.sequence > receipt.sequence)) {
    return undefined;
  }
  const laterEvents = aggregate.events.filter((event) => event.sequence > receipt.sequence);
  if (laterEvents.some((event) => event.type === "run.resumed")) return undefined;
  if (capture.sent) {
    const invalidatedTools = new Set(
      laterEvents.flatMap((event) => {
        if (event.type !== "command.scheduled") return [];
        const toolName = String(event.command.payload.toolName || "");
        return VALIDATION_VISUAL_TOOLS.has(toolName) || toolName === "run_command"
          ? [event.command.idempotencyKey]
          : [];
      }),
    );
    if (
      laterEvents.some(
        (event) =>
          event.type === "validation.completed" ||
          (event.type === "tool.completed" &&
            (event.effectKind === "external_operation" || invalidatedTools.has(event.idempotencyKey))),
      )
    ) {
      return undefined;
    }
  }
  return {
    role: "user",
    runtimeTurnId: run.turnId,
    content: [
      {
        type: "text",
        text: `Screenshot captured by MAIN during ${capture.sourceTool} (${capture.screenshotPath}). Inspect visible layout, alignment, clipping, and rendered state against the user's request. Report any visible defect or blank frame. A still screenshot alone cannot establish audio output or untested interactions.`,
      },
      { type: "image_url", image_url: { url: capture.imageDataUrl } },
    ],
  };
}

function logValidationVisualTransport(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  capture: RuntimeV2ValidationVisualCapture | undefined,
  serializedImageParts: number,
  omissionReason?: string,
) {
  ports.logStoreEvent("runtime_v2_validation_visual_transport", {
    turnId: command.run.turnId,
    runId: command.run.runId,
    commandKey: command.idempotencyKey,
    captureCommandKey: capture?.command.idempotencyKey ?? null,
    sourceTool: capture?.sourceTool ?? null,
    screenshotPath: capture?.screenshotPath ?? null,
    serializedImageParts,
    omissionReason: omissionReason ?? null,
  });
}

export async function withRuntimeV2ValidationVisualFallback<T>(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  signal: AbortSignal,
  request: () => Promise<T>,
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (
      signal.aborted ||
      ports.live.validationVisualImageRejected ||
      !isProviderImageContentCompatibilityErrorMessage(String(error)) ||
      !runtimeV2ValidationVisualMessage(aggregateForCurrentTurn(ports), command.run, ports.live.validationVisualCapture)
    ) {
      throw error;
    }
    ports.live.validationVisualImageRejected = true;
    logValidationVisualTransport(ports, command, ports.live.validationVisualCapture, 0, "provider_unsupported");
    return request();
  }
}

export function runtimeV2ValidationVisualRequestContext(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  aggregate: TurnAggregateV1 | null,
) {
  const capture = ports.live.validationVisualCapture;
  const rejected = ports.live.validationVisualImageRejected;
  const message = rejected ? undefined : runtimeV2ValidationVisualMessage(aggregate, command.run, capture);
  const messages = message ? [message] : [];
  const binding = resolveTurnVisualPayloadBinding(messages, { owner: command.run, expectedImageParts: 1 });
  return {
    messages,
    binding,
    instruction: () =>
      rejected
        ? "The selected model endpoint rejected screenshot images. Rely on structured DOM/geometry/accessibility assertions and guide the user on any remaining visual-appearance checks."
        : "",
    record(
      transport: VisualTransportReceipt | undefined,
      override?: { expectedImageParts: number; expectedBinding: VisualTransportRequestBinding | null },
    ) {
      if (!capture || !message) return;
      const expectedImageParts = override?.expectedImageParts ?? 1;
      const expectedBinding = override ? override.expectedBinding : binding;
      const delivery = resolveVisualContextDeliveryStateFromReceipt({
        expectedImageParts,
        expectedBinding,
        receipt: transport,
      });
      if (delivery.status === "delivered") capture.sent = true;
      logValidationVisualTransport(ports, command, capture, delivery.deliveredImageParts, transport?.omissionReason);
    },
  };
}

export function withRuntimeV2VisualFallbacks<T>(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  signal: AbortSignal,
  request: () => Promise<T>,
): Promise<T> {
  return withRuntimeV2GameViewFallback(ports, command, signal,
    () => withRuntimeV2ValidationVisualFallback(ports, command, signal, request));
}

export function runtimeV2TurnVisualRequestContext(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  aggregate: TurnAggregateV1 | null,
) {
  const gameView = runtimeV2GameViewRequestContext(ports, command, aggregate);
  const validationVisual = runtimeV2ValidationVisualRequestContext(ports, command, aggregate);
  const combinedVisualMessages: typeof gameView.messages =
    gameView.messages.length > 0 && validationVisual.messages.length > 0
      ? [{
          role: "user",
          runtimeTurnId: command.run.turnId,
          content: [
            ...(Array.isArray(gameView.messages[0]!.content) ? gameView.messages[0]!.content : []),
            ...(Array.isArray(validationVisual.messages[0]!.content) ? validationVisual.messages[0]!.content : []),
          ],
        }]
      : gameView.messages.length > 0
        ? gameView.messages
        : validationVisual.messages;
  const combinedExpectedImageParts = gameView.messages.length + validationVisual.messages.length;
  const combinedVisualBinding = combinedExpectedImageParts > 0
    ? resolveTurnVisualPayloadBinding(combinedVisualMessages, {
        owner: command.run,
        expectedImageParts: combinedExpectedImageParts,
      })
    : null;
  return {
    messages: combinedVisualMessages,
    binding: combinedVisualBinding,
    options: combinedVisualBinding ? { visualTransportBinding: combinedVisualBinding } : {},
    instruction: () => [gameView.instruction(), validationVisual.instruction()].filter(Boolean).join("\n"),
    record(transport: VisualTransportReceipt | undefined) {
      const override = combinedExpectedImageParts > 1
        ? { expectedImageParts: combinedExpectedImageParts, expectedBinding: combinedVisualBinding }
        : undefined;
      gameView.record(transport, override);
      validationVisual.record(transport, override);
    },
  };
}
