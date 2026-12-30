import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import { extractReadFileWindowMetadata, recordReadWindowCoverage } from "../readFileWindow";
import type { TurnAggregateV1 } from "./aggregate";
import { currentDirectExecuteValidationPasses } from "./executeEvidence";
import { scheduledCommandsByKey } from "./executionContract";
import { normalizeRuntimeV2FileIdentity } from "./fileIdentity";
import { RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS } from "./lifecycle";
import { taskSourceIndex } from "./turnTaskTargets";
import { hasRuntimeV2ValidationVerdict } from "./validationAttempt";
import {
  comparableMutationVersion, isRuntimeV2FileVersion, runtimeV2DeliveredWorkspacePaths, runtimeV2WorkspaceChangeReceipts,
} from "./validationReceipt";

type Stage = "discovering" | "scoped" | "handoff" | "diagnosed" | "stalled";
interface DeliveryProgress {
  readonly boundarySequence: number;
  readonly stage: Stage;
  readonly stageSequence: number;
  readonly modelMs: number;
  readonly sourceCount: number;
  readonly hasChanges: boolean;
}
const cache = new WeakMap<TurnAggregateV1, DeliveryProgress>();

/** The adapter only records this stop after its bounded recovery has failed.
 * Do not let a projection or scheduler bookkeeping open a fresh retry. */
export function exhaustedReasoningStop(state: TurnAggregateV1) {
  const run = state.run?.identity;
  if (!run || state.run?.status !== "running" || state.strategy !== "execute" ||
      state.objective.completionRequirement?.kind !== "workspace_change" || state.workPlan || state.sealedWorkPlan ||
      state.pendingToolCalls.length || state.scheduledCommands.length) return;
  for (let i = state.events.length - 1; i >= 0; i--) {
    const event = state.events[i]!;
    if (!("run" in event) || !event.run || !isSameCanonicalRunIdentity(event.run, run)) continue;
    if (event.type === "run.started" || event.type === "run.resumed" || event.type === "guidance.admitted" ||
        event.type === "provider.responded" || event.type === "tool.completed" || event.type === "validation.completed" ||
        event.type === "subagent.handoff_delivered" ||
        event.type === "subagent.completed" && event.status === "completed" && event.evidence.length) return;
    if (event.type === "command.completed" && event.status === "failed" &&
        (event.failureReasonCode === "reasoning_repetition" || event.failureReasonCode === "reasoning_only_timeout")) {
      const cmd = scheduledCommandsByKey(state).get(event.idempotencyKey);
      if (cmd?.kind === "request_model" && cmd.run && isSameCanonicalRunIdentity(cmd.run, run)) return event.failureReasonCode;
    }
  }
}

/** A delivery window belongs to a single user objective and execution attempt.
 * Reading a new file may advance investigation but never renews this window.
 * Only count settled model calls. Commands, permission dialogs and time in
 * suspend are not model work. A long window is advice, never a write grant. */
export function executionDeliveryProgress(state: TurnAggregateV1): DeliveryProgress | null {
  const run = state.run?.identity;
  if (!run || state.run?.status !== "running" || state.strategy !== "execute" || state.workPlan ||
      state.sealedWorkPlan || state.objective?.completionRequirement?.kind !== "workspace_change") return null;
  const cached = cache.get(state);
  if (cached) return cached;
  const commands = scheduledCommandsByKey(state);
  const sources = taskSourceIndex(state);
  const changes = new Set(runtimeV2WorkspaceChangeReceipts(state));
  const hasChanges = changes.size > 0 && runtimeV2DeliveredWorkspacePaths(state).length > 0;
  const verified = new Set(hasChanges ? currentDirectExecuteValidationPasses(state) : []);
  const versions = new Map<string, Set<string>>();
  const covered = new Set<string>();
  const ranges = new Map<string, Array<[number, number]>>();
  const files = new Set<string>();
  const reports = new Set<string>();
  const pending = new Map<string, number>();
  let boundarySequence = -1, scoped = -1, handoff = -1, diagnosed = -1, stalled = -1;
  let modelMs = 0, firstSource = -1;
  for (const event of state.events) {
    if (!("run" in event) || !event.run || !isSameCanonicalRunIdentity(event.run, run)) continue;
    let boundary = event.type === "run.started" || event.type === "run.resumed" || event.type === "guidance.admitted";
    if ((event.type === "tool.completed" || event.type === "subagent.completed") && changes.has(event)) {
      // No-op edits and oscillation between known versions still invalidate
      // acceptance receipts. They do not earn a new reasoning allowance.
      for (const item of event.evidence) {
        if (item.kind !== "mutation" || !isRuntimeV2FileVersion(item.version)) continue;
        const path = normalizeRuntimeV2FileIdentity(item.target, state.turn.workspaceKey);
        if (!path) continue;
        const seen = versions.get(path) ?? new Set<string>();
        const previous = comparableMutationVersion(item.previousVersion);
        const current = comparableMutationVersion(item.version)!;
        if (previous) seen.add(previous);
        if (!seen.has(current)) boundary = true;
        seen.add(current);
        versions.set(path, seen);
      }
      if (boundary) covered.clear();
    }
    // A repeated pass over the same criteria, paths and contract slot does
    // not buy a fresh investigation period. A baseline test is not delivery.
    if (event.type === "validation.completed" && verified.has(event) && event.authority?.kind === "direct_execute") {
      const a = event.authority;
      const key = JSON.stringify([a.contractSlot, [...a.criterionIds].sort(), [...a.targetPaths].sort()]);
      if (!covered.has(key)) { covered.add(key); boundary = true; }
    }
    if (boundary) {
      boundarySequence = event.sequence;
      pending.clear();
      reports.clear();
      modelMs = 0;
      firstSource = scoped = diagnosed = handoff = stalled = -1;
      files.clear();
      ranges.clear();
      continue;
    }
    if (event.type === "command.scheduled" && event.command.kind === "request_model") {
      pending.set(event.command.idempotencyKey, event.at);
    } else if (event.type === "provider.responded" || event.type === "command.completed") {
      const since = pending.get(event.idempotencyKey);
      pending.delete(event.idempotencyKey);
      if (since === undefined || firstSource < 0 && diagnosed < 0 && handoff < 0) continue;
      modelMs += Math.max(0, event.at - since);
      if (stalled < 0 && modelMs >= RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS) stalled = event.sequence;
    } else if (event.type === "validation.completed" && !event.passed && hasRuntimeV2ValidationVerdict(event)) {
      if (diagnosed < 0) diagnosed = event.sequence;
    } else if (event.type === "subagent.completed" && event.status === "completed" && event.report &&
        (event.evidence.length || event.inheritedEvidence?.length)) {
      reports.add(event.jobId);
    } else if (event.type === "subagent.handoff_delivered" && reports.has(event.jobId)) {
      if (handoff < 0) handoff = event.sequence;
    } else if (event.type === "tool.completed" && event.status === "succeeded" && event.receiptOrigin !== "replayed") {
      const cmd = commands.get(event.idempotencyKey);
      if (cmd?.kind !== "execute_tool" || !cmd.run || cmd.payload.toolName !== "read_file" ||
          !isSameCanonicalRunIdentity(cmd.run, run) || cmd.payload.reusedReadReceiptDigest ||
          typeof cmd.payload.toolCallId !== "string" || !sources.readCalls.has(cmd.payload.toolCallId)) continue;
      // Do not let subsequent invalidation of this version erase elapsed time.
      if (firstSource < 0) firstSource = event.sequence;
      const window = extractReadFileWindowMetadata(event.modelContent ?? "");
      if (!window?.contentVersion || !window.returnedChars) continue;
      const path = normalizeRuntimeV2FileIdentity(window.path, state.turn.workspaceKey);
      if (!path || !sources.currentRunReads.has(path) ||
          sources.currentReads.get(path) !== comparableMutationVersion(window.contentVersion) ||
          !event.evidence.some(item => item.kind === "source" && item.version === window.contentVersion &&
            normalizeRuntimeV2FileIdentity(item.target, state.turn.workspaceKey) === path)) continue;
      const key = JSON.stringify([path, window.contentVersion]);
      if (!recordReadWindowCoverage(ranges, key, window)) continue;
      files.add(path);
      const complete = ranges.get(key + ":lines")?.some(([a, b]) => a === 1 && b > window.totalLines) ||
        ranges.get(key + ":chars")?.some(([a, b]) => a === 0 && b >= window.totalChars);
      // A navigation result or the first fragment of a large file is not a
      // scope. Independent excerpts can suffice without reading to EOF.
      if (scoped < 0 && (complete || files.size > 1)) scoped = event.sequence;
    }
  }
  const stage = stalled >= 0 ? "stalled" : diagnosed >= 0 ? "diagnosed" :
    handoff >= 0 ? "handoff" : scoped >= 0 ? "scoped" : "discovering";
  const result: DeliveryProgress = { stage, boundarySequence, modelMs, sourceCount: files.size,
    hasChanges, stageSequence: { stalled, diagnosed, handoff, scoped, discovering: -1 }[stage] };
  cache.set(state, result);
  return result;
}
