import { logCollaboration } from "../../lib/sessionCollaborationLog";
import {
  activeCollaboration, pendingSessionWork, cleanCollaborationTarget, COORDINATE_SESSIONS, sessionMemberFor,
  scopeOverlaps, type SessionDraft, type SessionWorkReport,
} from "../../lib/sessionCollaboration";
import type { RuntimeV2Command, RuntimeV2NormalizedToolCall } from "../../lib/runtime-v2/contracts";
import { sameRuntimeV2File } from "../../lib/runtime-v2/fileIdentity";
import type { AppState } from "../useAppStore";
import { sameSessionRun } from "../managedSessionControl";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { probeSubagentDiskAvailability } from "./executionSubagentStaging";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { runtimeV2ProviderToolCallIdentity } from "./providerToolSurface";
import { canCoordinate } from "./sessionCollaborationTools";
import { runtimeV2PendingGuidance } from "../../lib/runtime-v2/guidance";
import { notifySessionCoordinators, waitForMember } from "./sessionCoordinator";

function canReport(state: AppState, ports: RuntimeV2ExecutionPortsInput, run: RuntimeV2Command["run"]) {
  const link = sessionMemberFor(state, ports.context);
  if (!link || run.sessionKey !== ports.context.runSessionKey) return false;
  const parent = state.runtimeBySessionKey[link.parent.sessionKey];
  const batch = parent && activeCollaboration(parent, link.parent.turnId);
  if (parent?.planLifecycle?.sessionEpoch !== link.parent.sessionEpoch || batch?.id !== link.batchId) return false;
  return batch.assignments.some(a => a.taskId === link.taskId && a.attempt === link.attempt &&
    a.owner?.sessionKey === link.parent.sessionKey && sameSessionRun(a.owner, link.parent) &&
    (a.phase === "queued" || a.phase === "running" && a.member?.sessionKey === run.sessionKey &&
      a.member.sessionId === ports.context.runSessionId && sameSessionRun(a.member, run)));
}

/** The worker is a real managed session, using the source-only runtime.
 * A report can change its own transcript and nothing in the project. */
export async function prepareSessionChange(
  ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command, args: Record<string, unknown>, signal: AbortSignal,
) {
  const state: AppState = ports.get();
  const link = sessionMemberFor(state, ports.context);
  const run = command.run;
  const failure = (message: string, reason = "scope") => {
    logCollaboration("draft_rejected", { link, reason, warning: true });
    return { ok: false, message };
  };
  const current = aggregateForCurrentTurn(ports)?.run;
  if (!link || !ports.set || current?.status !== "running" || !sameSessionRun(current.identity, run) ||
      current.identity.sessionKey !== run.sessionKey || run.sessionKey !== ports.context.runSessionKey) {
    return failure("This member no longer owns this task.", "owner_changed");
  }
  const message = typeof args.message === "string" ? args.message.trim().slice(0, 1600) : "";
  if (!message) return failure("Report what you changed or what you need from the coordinator.");
  const path = cleanCollaborationTarget(args.path);
  let draft: SessionDraft | undefined;
  if (args.path !== undefined || args.content !== undefined || args.search_text !== undefined) {
    if (!path || !link.targets.includes(path) || typeof args.content !== "string") {
      return failure("Use a file assigned to you and provide content. Report any need for other files as a blocker.");
    }
    const source = ports.live.latestProviderRequestSourceCoverage.find(file =>
      sameRuntimeV2File(file.target, path, ports.context.runWorkspace));
    const search = typeof args.search_text === "string" ? args.search_text : undefined;
    if (search !== undefined) {
      if (!search || search === args.content || !source || !source.windows.some(window => window.content.includes(search))) {
        return failure("Read the relevant current lines and copy a unique exact search_text before proposing a change.", "source_coverage");
      }
    } else if (args.search_text !== undefined || !args.content ||
               await probeSubagentDiskAvailability(ports, path) !== "absent") {
      return failure("Creation needs a confirmed absent file. For an existing file read it, then include search_text.", "not_confirmed_absent");
    }
    draft = { id: command.idempotencyKey, path, baseVersion: search === undefined ? null : source!.version,
      ...(search !== undefined && { search }), content: args.content };
  }
  signal.throwIfAborted();
  let saved = false;
  let revision = 0;
  ports.set((latest: AppState) => {
    if (latest.currentTurnId !== run.turnId || latest.planLifecycle.sessionEpoch !== run.sessionEpoch ||
        latest.planLifecycle.sessionKey !== run.sessionKey || !canReport(latest, ports, run)) return {};
    return { conversationTurns: latest.conversationTurns.map(turn => {
      if (turn.id !== run.turnId) return turn;
      const old = turn.sessionWorkReport;
      if (old && !sameSessionRun(old.run, run)) return turn;
      const drafts = old?.drafts ?? [];
      const previous = old ? [{revision: old.revision, message: old.message, blocked: old.blocked === true}] : [];
      const report: SessionWorkReport = { run, revision: (old?.revision ?? 0) + 1, message, blocked: args.blocked === true,
        history: [...(old?.history ?? previous), { revision: (old?.revision ?? 0) + 1, message, blocked: args.blocked === true }],
        drafts: draft ? [...drafts.filter(d => d.path !== draft.path), draft] : drafts };
      saved = true;
      revision = report.revision;
      return { ...turn, sessionWorkReport: report };
    }) };
  });
  if (saved) logCollaboration(draft ? "draft_prepared" : "member_report", {
    link, sessionId: ports.context.runSessionId ?? undefined, revision, blocked: args.blocked === true,
    reason: draft ? (draft.baseVersion === null ? "create" : "replace") : "progress",
  });
  if (!saved) logCollaboration("member_ignored", { link, reason: "assignment_closed", warning: true });
  if (saved && args.blocked === true) {
    // This is a local wait. The worker holds no provider slot while its
    // coordinator inspects the report or continues unrelated work.
    notifySessionCoordinators();
    while (canReport(ports.get(), ports, run)) {
      signal.throwIfAborted();
      const aggregate = aggregateForCurrentTurn(ports);
      if (aggregate?.run?.status !== "running" || !sameSessionRun(aggregate.run.identity, run)) break;
      if (runtimeV2PendingGuidance(aggregate)) {
        ports.set((latest: AppState) => {
          if (!canReport(latest, ports, run)) return {};
          return { conversationTurns: latest.conversationTurns.map(t => {
            const report = t.sessionWorkReport;
            return t.id === run.turnId && report?.revision === revision && sameSessionRun(report.run, run)
              ? { ...t, sessionWorkReport: { ...report, blocked: false } } : t;
          }) };
        });
        logCollaboration("guidance_received", { link, sessionId: ports.context.runSessionId ?? undefined, revision });
        return { ok: true, report: message, projectWritten: false,
          next: "Follow the coordinator's new guidance within your original file scope." };
      }
      await waitForMember(signal);
    }
    signal.throwIfAborted();
    return failure("This assignment has ended. Do not resume it.", "owner_changed");
  }
  return saved ? { ok: true, staged: draft?.path, report: message, projectWritten: false,
    next: "Finish any remaining independent files, then summarize your handoff. The coordinator owns all writes and verification." }
    : failure("Report rejected because the member changed.");
}

/** Expand only an exact, delivered draft. Normal file tools still own
 * authorization, source coverage, the effect fence, Diff and validation.
 * Never trust a tool name or path embedded in the worker's prose. */
export function bindSessionDraft(ports: RuntimeV2ExecutionPortsInput, call: RuntimeV2NormalizedToolCall,
    bound: Map<string, SessionDraft>): RuntimeV2NormalizedToolCall {
  if (call.name !== COORDINATE_SESSIONS || call.arguments.action !== "apply" || !canCoordinate(ports)) return call;
  const batch = activeCollaboration(ports.get(), ports.context.turnId);
  const draft = batch?.assignments.filter(a => a.phase === "review").flatMap(a => a.drafts ?? [])
    .find(d => d.id === call.arguments.draft_id);
  const assignment = batch?.assignments.find(item => item.drafts?.includes(draft!));
  if (!draft || !cleanCollaborationTarget(draft.path)) {
    logCollaboration("draft_rejected", { batch, reason: "unknown_draft", warning: true });
    return call;
  }
  if (draft.baseVersion !== null && (!draft.search || !ports.live.latestProviderRequestSourceCoverage.some(source =>
      sameRuntimeV2File(source.target, draft.path, ports.context.runWorkspace) && source.version === draft.baseVersion))) {
    logCollaboration("draft_rejected", { batch, assignment, reason: "read_or_version_mismatch", warning: true });
    return call;
  }
  logCollaboration("draft_selected", { batch, assignment });
  bound.set(call.id, draft);
  return draft.baseVersion === null
    ? { ...call, name: "write_file", arguments: { path: draft.path, content: draft.content } }
    : { ...call, name: "replace_in_file", arguments: { path: draft.path, search_text: draft.search, replace_text: draft.content } };
}

export function sessionWriteConflict(ports: RuntimeV2ExecutionPortsInput, targets: readonly string[]) {
  const batch = activeCollaboration(ports.get(), ports.context.turnId);
  return batch?.assignments.find(item => (item.stoppedByUser || item.phase === "running" || item.phase === "queued") &&
    targets.some(path => item.targets.some(t => scopeOverlaps(t, path) ||
      sameRuntimeV2File(t, path, ports.context.runWorkspace))));
}

export function recordSessionWrite(ports: RuntimeV2ExecutionPortsInput, targets: readonly string[]) {
  const { turnId, runWorkspace } = ports.context;
  if (!targets.length || !activeCollaboration(ports.get(), turnId)) return;
  ports.set?.((state: AppState) => ({ conversationTurns: state.conversationTurns.map(turn => {
    const batch = turn.collaboration;
    if (turn.id !== turnId || !batch) return turn;
    const assignments = batch.assignments.map(item => {
      const applied = item.targets.filter(path => targets.some(target => sameRuntimeV2File(path, target, runWorkspace)));
      if (!applied.length || item.phase === "canceled") return item;
      const all = [...new Set([...(item.applied ?? []), ...applied])];
      logCollaboration("write_confirmed", { batch, assignment: item, applied: all.length });
      return { ...item, applied: all, drafts: item.drafts?.filter(d => !all.includes(d.path)),
        phase: item.targets.every(path => all.includes(path)) ? "applied" as const : item.phase };
    });
    return { ...turn, collaboration: { ...batch, assignments } };
  }) }));
}

// A wait follows live membership, not the parent's last file revision.
// Only a failed task is eligible for a new attempt with identical arguments.
export function refreshSessionActions(ports: RuntimeV2ExecutionPortsInput, call: RuntimeV2NormalizedToolCall,
    completed: Set<string>, rejected: Set<string>) {
  const batch = activeCollaboration(ports.get(), ports.context.turnId);
  const observing = ["wait", "status"].includes(String(call.arguments.action)) && pendingSessionWork(batch).length;
  const retrying = call.arguments.action === "assign" && Array.isArray(call.arguments.tasks) &&
    call.arguments.tasks.some(t => batch?.assignments.some(a => a.taskId === t?.task_id &&
      (a.phase === "failed" || a.phase === "blocked")));
  if (observing || retrying) {
    const identity = runtimeV2ProviderToolCallIdentity(call);
    completed.delete(identity);
    rejected.delete(identity);
  }
}
