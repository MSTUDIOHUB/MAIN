import { logCollaboration } from "../lib/sessionCollaborationLog";
import type { AppState, Session } from "./useAppStore";
import type { ConversationTurn } from "../lib/workflowModels";
import { COORDINATE_SESSIONS, hasOutstandingSessionWork, newSessionCollaboration, scopeOverlaps,
  type SessionAssignment, type SessionCollaboration } from "../lib/sessionCollaboration";
import { normalizeRuntimeV2Checkpoint } from "../lib/runtime-v2/checkpoint";
import { deriveRuntimeV2TurnTasks } from "../lib/runtime-v2/turnTasks";
import { runtimeV2DeliveredWorkspacePaths } from "../lib/runtime-v2/validationReceipt";
import { effectIdentityDigest, mayHaveDispatched, uncertainEffects } from "../lib/runtime-v2/effectDispatch";
import { sameRuntimeV2File } from "../lib/runtime-v2/fileIdentity";
import { resolveWorkspaceMutationTargets } from "../lib/workspaceMutationTools";
import { loadProjectSession } from "../lib/ipc";
import { getContinuableApprovedWorkPlan } from "./runtimeV2/approvedPlanContinuation";
import { sameSessionRun } from "./managedSessionControl";
import type { TurnAggregateV1 } from "../lib/runtime-v2/aggregate";

export function restoredCollaboration(batch: SessionCollaboration | undefined, aggregate?: TurnAggregateV1) {
  if (!batch || !["active","stopping"].includes(batch.state)) return batch;
  const result = aggregate?.terminalOutcome?.resultKind;
  const state = result === "success" && !hasOutstandingSessionWork(batch) ? "completed"
    : result === "canceled" || batch.state === "stopping" ? "stopped" : "paused";
  const restored = withCollaborationEffects({ ...batch, state }, aggregate);
  logCollaboration("restore", { batch: restored, reason: "manual_continue", uncertain: restored.uncertain?.length ?? 0 });
  return restored;
}

function inheritedEffects(source: TurnAggregateV1, batch?: SessionCollaboration) {
  const workspace = source.turn.workspaceKey;
  const uncertain = [...(batch?.uncertain ?? [])];
  const pending = [...uncertainEffects(source), ...source.scheduledCommands.filter(c => mayHaveDispatched(source, c))];
  for (const command of pending) {
    const name = String(command.payload.toolName ?? command.kind);
    if (name === COORDINATE_SESSIONS) continue; // member runs can only submit drafts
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

function memberRecord(state: AppState, workspace: string, order: SessionAssignment, batchId: string) {
  return state.sessionsByWorkspace[workspace]?.find(s => {
    const link = s.collaborationMember;
    return link && link.batchId === batchId && order.taskId === link.taskId && order.attempt === link.attempt &&
      link.parent.sessionKey === state.planLifecycle.sessionKey && link.parent.sessionEpoch === state.planLifecycle.sessionEpoch &&
      (!order.owner || sameSessionRun(link.parent, order.owner)) &&
      (!order.member || s.id === order.member.sessionId && s.planLifecycleEpoch === order.member.sessionEpoch &&
        s.managedDispatch?.turnId === order.member.turnId);
  });
}

/** A child may have persisted a report after the parent's last checkpoint.
 * Only recover that exact dispatch. An unacknowledged process or missing
 * record cannot be treated as a successful edit. */
async function recoverOrder(state: AppState, workspace: string, batchId: string, order: SessionAssignment,
    delivered: readonly string[]): Promise<SessionAssignment> {
  if (order.phase === "applied" || order.stoppedByUser) return order;
  const applied = order.targets.filter(path => delivered.some(target => sameRuntimeV2File(target, path, workspace)) ||
    order.applied?.includes(path));
  if (applied.length === order.targets.length) return { ...order, phase: "applied", drafts: [], applied };
  const record = memberRecord(state, workspace, order, batchId);
  let drafts = order.drafts ?? [];
  let message = order.message;
  let member = order.member;
  if (record?.managedDispatch && !drafts.length && ["queued", "running", "canceled"].includes(order.phase)) {
    const key = workspace + ":" + record.id;
    const turnId = record.managedDispatch.turnId;
    const live = state.runtimeBySessionKey[key];
    if (live?.isGenerating || live?.abortController || live?.activeActionRequest?.status === "pending") throw new Error("Member still active");
    let snapshot: Session["runtimeSnapshot"] = live ?? record.runtimeSnapshot;
    if (!snapshot?.conversationTurns?.length && !record.recordingDisabled) {
      const persisted: Session = await loadProjectSession(workspace, record.id);
      if (persisted?.planLifecycleEpoch !== record.planLifecycleEpoch ||
          persisted?.managedDispatch?.operationId !== record.managedDispatch.operationId) throw new Error("Member ownership changed");
      snapshot = persisted.runtimeSnapshot;
    }
    const run = normalizeRuntimeV2Checkpoint(snapshot?.runtimeV2Checkpoints?.[turnId], {
      sessionEpoch: record.planLifecycleEpoch, sessionKey: key, workspaceKey: workspace, turnId,
    })?.aggregate.run?.identity;
    const report = snapshot?.conversationTurns?.find(t => t.id === turnId)?.sessionWorkReport;
    if (run && report && (!member || sameSessionRun(member, run)) && report.run.sessionKey === key && sameSessionRun(report.run, run)) {
      member = { ...run, sessionId: record.id };
      drafts = report.drafts.filter(d => order.targets.includes(d.path));
      message = report.message;
    }
  }
  drafts = drafts.filter(d => !applied.includes(d.path));
  return { ...order, applied, drafts, message, member, notice: undefined,
    phase: drafts.length ? "review" : order.phase === "returned" ? "returned" : "failed" };
}

const continuing = new Set<string>();

/** Only presentation state is copied. The queue grants a fresh Turn and
 * revalidates any reviewed WorkPlan. No old command or approval is replayed. */
export async function continueSessionCollaboration(get: () => AppState, turnId: string) {
  const state = get();
  const sessionKey = state.getCurrentSessionKey();
  const workspace = state.currentWorkspace;
  const sessionEpoch = state.planLifecycle.sessionEpoch;
  if (!workspace || !sessionKey || !sessionEpoch || continuing.has(sessionKey)) return false;
  const turn = state.conversationTurns.find(t => t.id === turnId);
  const original = turn?.collaboration;
  if (!turn || turn.workspaceInstructionSource === "managed_session" ||
      original && !["paused", "stopped"].includes(original.state)) return false;
  const current = () => {
    const latest = get();
    return latest.getCurrentSessionKey() === sessionKey && latest.planLifecycle.sessionEpoch === sessionEpoch &&
      !latest.activeActionRequest && !latest.abortController && !latest.isGenerating &&
      !latest.workspaceTurnQueue?.entries.length && !latest.conversationTurns.some(t => t.collaboration?.previousTurnId === turnId) &&
      latest.conversationTurns.find(t => t.id === turnId)?.collaboration === original;
  };
  if (!current()) return false;
  const source = normalizeRuntimeV2Checkpoint(state.runtimeV2Checkpoints?.[turnId], {
    workspaceKey: workspace, sessionKey, sessionEpoch, turnId,
  })?.aggregate;
  if (!source && (!original || original.assignments.length)) return false;
  const language = state.config.language === "en" ? "en" : "zh";
  const plan = source?.strategy === "plan" || source?.planContinuation
    ? getContinuableApprovedWorkPlan(state, turnId) : null;
  if ((source?.strategy === "plan" || source?.planContinuation) && !plan) return false;
  logCollaboration("resume_requested", { batch: original, origin: original ? "continuation" : "checklist" });
  continuing.add(sessionKey);
  try {
    if (plan?.commit.artifact.documentRef && !await state.verifyPlanDocumentAvailable(plan.commit.artifact.documentRef)) return false;
    const delivered = [...new Set([...(original?.delivered ?? []), ...(source ? runtimeV2DeliveredWorkspacePaths(source) : [])])];
    const uncertain = source ? inheritedEffects(source, original) : [];
    const assignments = await Promise.all((original?.assignments ?? []).map(a =>
      recoverOrder(state, workspace, original!.id, a, delivered)));
    const tasks = source ? deriveRuntimeV2TurnTasks(source, language) : [];
    const sourceTasks = (tasks.length ? tasks : original?.sourceTasks ?? []).map(t => {
      const held = assignments.find(a => a.taskId === t.id);
      const applied = held?.phase === "applied" || t.targets?.length && t.targets.every(p => delivered.some(d => scopeOverlaps(p, d)));
      return { ...t, status: held?.stoppedByUser ? "canceled" as const : applied ? "applied" as const :
        t.status === "canceled" && t.interrupted ? "pending" as const : t.status };
    });
    if (!current() || !original && !sourceTasks.some(t => t.kind === "change" &&
      !["applied","completed","canceled","skipped","no_change"].includes(t.status))) return false;
    const text = (language === "zh"
      ? "继续剩余任务。先核对项目现状，保留已完成的修改，检查待核对的草稿和未确认的操作，再完成其余工作并验证。"
      : "Continue the remaining work. Check current files, saved drafts and uncertain operations first. Preserve delivered changes and verify.") +
      "\n\n" + (turn.userPrompt || turn.title);
    const accepted = await state.acceptWorkspaceInstruction({
      text, source: "composer", images: [], contextMentions: [], attachedFiles: [],
      dispatchHints: JSON.parse(JSON.stringify({ sessionCollaboration: true, fromHistory: true,
        ...(plan && { approvedPlanContinuation: plan.reference, preservePlanState: true }),
        ...(source && { resolvedIntent: "execute", runtimeIntentOverride: "execute",
          inheritedRestrictions: source.objective.capabilityRestrictions,
          inheritedApprovals: source.objective.approvalRequiredCapabilities }),
        turnTitle: turn.title,
      })),
      collaborationResume: { sessionKey, sessionEpoch, sourceTurn: turn, build: (nextId, at) => ({
        ...newSessionCollaboration(nextId, at), ...(original && { id: original.id, startedAt: original.startedAt }),
        assignments, previousTurnId: turnId, delivered, uncertain, sourceTasks,
      }) },
    });
    logCollaboration(accepted.accepted ? "resume_accepted" : "resume_rejected", { batch: original, warning: !accepted.accepted,
      remaining: assignments.filter(a => a.phase !== "applied").length,
      drafts: assignments.reduce((count, a) => count + (a.drafts?.length ?? 0), 0), uncertain: uncertain.length });
    return accepted.accepted;
  } catch {
    logCollaboration("resume_rejected", { batch: original, warning: true, reason: "restore_failed" });
    return false;
  } finally {
    continuing.delete(sessionKey);
  }
}

export interface CollaborationResume {
  sessionKey: string;
  sessionEpoch: string;
  sourceTurn: ConversationTurn;
  build: (nextTurn: string, at: number) => SessionCollaboration;
}
