import { logCollaboration } from "../lib/sessionCollaborationLog";
import { hasOutstandingSessionWork, type SessionCollaboration } from "../lib/sessionCollaboration";
import { runtimeV2DeliveredWorkspacePaths } from "../lib/runtime-v2/validationReceipt";
import { effectIdentityDigest, mayHaveDispatched, uncertainEffects } from "../lib/runtime-v2/effectDispatch";
import { sameRuntimeV2File } from "../lib/runtime-v2/fileIdentity";
import { resolveWorkspaceMutationTargets } from "../lib/workspaceMutationTools";
import type { TurnAggregateV1 } from "../lib/runtime-v2/aggregate";

export function restoredCollaboration(batch: SessionCollaboration | undefined, aggregate?: TurnAggregateV1) {
  if (!batch || !["active","stopping"].includes(batch.state)) return batch;
  const result = aggregate?.terminalOutcome?.resultKind;
  const state = result === "success" && !hasOutstandingSessionWork(batch) ? "completed"
    : result === "canceled" || batch.state === "stopping" ? "stopped" : "paused";
  const restored = withCollaborationEffects({ ...batch, state }, aggregate);
  logCollaboration("restore", { batch: restored, reason: "history", uncertain: restored.uncertain?.length ?? 0 });
  return restored;
}

function inheritedEffects(source: TurnAggregateV1, batch?: SessionCollaboration) {
  const workspace = source.turn.workspaceKey;
  const uncertain = [...(batch?.uncertain ?? [])];
  const pending = [...uncertainEffects(source), ...source.scheduledCommands.filter(c => mayHaveDispatched(source, c))];
  for (const command of pending) {
    const name = String(command.payload.toolName ?? command.kind);
    const identity = effectIdentityDigest(command, workspace);
    if (uncertain.some(item => item.identity === identity)) continue;
    const args = (command.payload.arguments ?? {}) as Record<string, unknown>;
    const targets = resolveWorkspaceMutationTargets(name, args, String(command.payload.target ?? ""));
    uncertain.push({ name, identity, targets });
  }
  return uncertain;
}

/** Refresh the coordinator's durable receipts even when a stop interrupts
 * the handoff between a file operation and the next provider iteration. */
export function withCollaborationEffects(batch: SessionCollaboration, source?: TurnAggregateV1): SessionCollaboration {
  if (!source) return batch;
  const workspace = source.turn.workspaceKey;
  const delivered = [...new Set([...(batch.delivered ?? []), ...runtimeV2DeliveredWorkspacePaths(source)])];
  const uncertain = inheritedEffects(source, batch);
  const assignments = batch.assignments.map(order => {
    if (order.phase === "applied" || !order.targets.length) return order;
    const applied = order.targets.filter(p => order.applied?.includes(p) || delivered.some(d => sameRuntimeV2File(d, p, workspace)));
    if (applied.length === 0) return order;
    return { ...order, applied, drafts: order.drafts?.filter(d => !applied.includes(d.path)),
      ...(applied.length === order.targets.length && { phase: "applied" as const }) };
  });
  return { ...batch, delivered, uncertain, assignments };
}
