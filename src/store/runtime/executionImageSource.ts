import { originalImage } from "../../lib/chat/imageSnapshot";
import { promoteCanvasAssetToWorkspace } from "../../lib/canvasStorage";
import { normalizeRuntimeV2Checkpoint } from "../../lib/runtime/checkpoint";
import { scheduledCommandsByKey } from "../../lib/runtime/executionContract";
import { isArtifactTool } from "../../lib/runtime/workspaceReadPolicy";
import { verifiedAttachment } from "../../lib/runtime/skillArtifactEscape";
import { isSameCanonicalRunIdentity } from "../../lib/turnRuntimeContract";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

/** Only trust attachments bound to actual commands in this conversation.
 * No user-supplied path or vault id authorizes a read. */
function deliveredImage(ports: RuntimeV2ExecutionPortsInput, ref: string) {
  const { runSessionKey: sessionKey, runSessionEpoch: sessionEpoch, turnId } = ports.context;
  const state = ports.get();
  const turns = state.conversationTurns ?? [];
  const current = turns.findIndex((turn: { id: string }) => turn.id === turnId);
  const ids = [turnId];
  if (sessionEpoch) for (let i = current - 1; i >= 0; i--) {
    const turn = turns[i];
    if (turn.uiVisibility !== "internal") ids.push(turn.id);
  }
  for (const id of ids) {
    const aggregate = normalizeRuntimeV2Checkpoint(state.runtimeV2Checkpoints?.[id],
      { sessionKey, sessionEpoch, turnId: id })?.aggregate;
    if (!aggregate || aggregate.turn.sessionKey !== sessionKey || (sessionEpoch && aggregate.turn.sessionEpoch !== sessionEpoch)) continue;
    const scheduled = scheduledCommandsByKey(aggregate);
    for (const event of [...aggregate.events].reverse()) {
      if (event.type !== "tool.completed" || event.status !== "succeeded" || event.receiptOrigin === "replayed") continue;
      const item = event.presentation?.artifact;
      if (!item || item.mimeType !== "image/png") continue;
      const command = scheduled.get(event.idempotencyKey);
      const name = String(command?.payload.toolName ?? "");
      if (command?.kind !== "execute_tool" || !isArtifactTool(name) || !isSameCanonicalRunIdentity(command.run, event.run) ||
          !verifiedAttachment(event, (command.payload.arguments ?? {}) as Record<string, unknown>, name)) continue;
      const source = ref === "latest" ? item : [item, ...item.layers ?? []].find(a => a.name === ref);
      if (source) return source;
    }
  }
}

export async function imageSource(ports: RuntimeV2ExecutionPortsInput, ref: string) {
  if (/^[1-9]\d*$/.test(ref)) {
    const input = ports.live.messages.find(m => m.role === "user" && m.runtimeTurnId === ports.context.turnId);
    if (input && Array.isArray(input.content)) {
      const url = input.content.flatMap(p => p.type === "image_url" ? [p.image_url.url] : [])[Number(ref) - 1];
      if (url && /^data:image\/(png|jpeg|webp|gif);base64,/i.test(url)) return url;
    }
  } else {
    // Inspect once under workspace read authorization. Reuse those exact bytes,
    // never reopen a model-supplied path or silently follow a later file change.
    const inspected = ports.live.inspectedImageInputs;
    if (inspected && inspected.run.turnId === ports.context.turnId &&
        inspected.run.sessionKey === ports.context.runSessionKey &&
        inspected.run.sessionEpoch === ports.context.runSessionEpoch) {
      const url = inspected.sources.get(ref);
      if (url) return url;
    }
    const source = deliveredImage(ports, ref);
    if (source) return originalImage(source);
  }
  throw Error("Use an attached image number, an earlier PNG attachment name, latest, or a path from the current inspect_images result.");
}

export async function saveImageAttachment(ports: RuntimeV2ExecutionPortsInput, args: Record<string, unknown>, signal: AbortSignal) {
  const workspace = ports.context.runWorkspace;
  const { name, path } = args;
  if (!workspace || typeof name !== "string" || typeof path !== "string" || !/\.png$/i.test(path) ||
      path !== path.trim() || /[\\:\x00-\x1f]/.test(path) || path.split("/").some(v => !v || v === "." || v === "..") ||
      Object.keys(args).some(k => k !== "name" && k !== "path")) throw Error("Use a new project-relative .png path and a PNG attachment name.");
  const file = deliveredImage(ports, name);
  if (!file?.assetId) throw Error("A verified MAIN image attachment is required.");
  signal.throwIfAborted();
  const saved = await promoteCanvasAssetToWorkspace(file.assetId, workspace, path, false);
  return { success: true, changedPaths: [saved], message: "Saved PNG to " + saved,
    mutationVersions: [{ path: saved, version: "sha256-" + file.assetId, previousVersion: "deleted" }] };
}
