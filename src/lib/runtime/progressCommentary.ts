import type { TurnAggregateV1 } from "./aggregate";
import { scheduledCommandsByKey } from "./executionContract";
import {
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
  validateRuntimeV2TurnTasksSubmission,
} from "./turnTaskReceipt";
import { isIsolatedTestAttempt } from "./validationAttempt";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";

const INTERNAL_OBSERVATION_IDS = new Set([
  "rules-source-snapshot",
  "plan-draft-source",
]);

function normalizeWorkspaceRelativePath(target: string, workspaceKey: string): string {
  const normalized = target.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return "";
  const workspace = workspaceKey.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const relative = workspace && normalized.startsWith(`${workspace}/`)
    ? normalized.slice(workspace.length + 1)
    : normalized;
  return relative.replace(/^\.\//, "");
}

function moduleGroupForPath(relativePath: string): string {
  const parts = relativePath.split("/").filter(Boolean);
  return parts.length >= 2 ? parts.slice(0, Math.min(2, parts.length - 1)).join("/") : ".";
}

function hasCompletedTaskUpdate(
  modelContent: string | undefined,
  rawArguments: unknown,
): boolean {
  let candidateArgs: Record<string, unknown> | null = null;
  if (typeof modelContent === "string" && modelContent.trim()) {
    try {
      const parsed = JSON.parse(modelContent);
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).tasks)) {
        candidateArgs = { tasks: (parsed as Record<string, unknown>).tasks };
      }
    } catch {
      // Fall back to the scheduled command arguments below.
    }
  }
  if (!candidateArgs && rawArguments && typeof rawArguments === "object") {
    candidateArgs = rawArguments as Record<string, unknown>;
  }
  if (!candidateArgs) return false;
  const validated = validateRuntimeV2TurnTasksSubmission(candidateArgs);
  return validated.ok && validated.tasks.some((task) => task.status === "completed");
}

/**
 * Pure, event-sourced check for whether the active Run is about to make its
 * first live provider decision (in the current Plan or Execute/Analyze phase)
 * and has not yet emitted any opening or milestone commentary.
 *
 * Synthetic intake `preparedWorkspaceRead` responses do not consume the opening
 * turn, so the first real model call after preflight reads still gives the
 * user a brief opening summary. After `work_plan.approved`, the Run enters
 * Execute within the same Run identity and gets one opening turn there too.
 */
export function isRuntimeV2OpeningCommentaryDue(
  aggregate: TurnAggregateV1 | null | undefined,
): boolean {
  const run = aggregate?.run?.identity;
  if (!aggregate || !run || aggregate.terminalOutcome) return false;
  const runEvents = aggregate.events
    .filter((event) => "run" in event && isSameCanonicalRunIdentity(event.run, run))
    .slice()
    .sort((left, right) => left.sequence - right.sequence);

  let boundarySeq = -1;
  for (const event of runEvents) {
    if (event.type === "work_plan.approved") {
      boundarySeq = Math.max(boundarySeq, event.sequence);
    }
  }

  const commentaryPrefix = `${run.turnId}:provider-commentary:`;
  for (const event of runEvents) {
    if (event.sequence <= boundarySeq) continue;
    if (
      event.type === "projection.published" &&
      event.audience === "chat_milestone" &&
      event.projection?.dedupeKey.startsWith(commentaryPrefix)
    ) {
      return false;
    }
    if (event.type === "provider.responded" && event.result.preparedWorkspaceRead !== true) {
      return false;
    }
  }

  return true;
}

/**
 * Pure, event-sourced check for whether the active Run has reached a phase
 * transition or meaningful milestone worth a brief progress update alongside
 * the next native tool call. Routine single reads, ordinary shell commands,
 * and replayed receipts never trigger a prompt.
 */
export function isRuntimeV2MilestoneCommentaryDue(
  aggregate: TurnAggregateV1 | null | undefined,
): boolean {
  const run = aggregate?.run?.identity;
  if (!aggregate || !run) return false;
  const runEvents = aggregate.events
    .filter((event) => "run" in event && isSameCanonicalRunIdentity(event.run, run))
    .slice()
    .sort((left, right) => left.sequence - right.sequence);
  if (runEvents.length === 0) return false;

  const commentaryPrefix = `${run.turnId}:provider-commentary:`;
  let lastCommentarySeq = -1;
  for (const event of runEvents) {
    if (
      event.type === "projection.published" &&
      event.audience === "chat_milestone" &&
      event.projection?.dedupeKey.startsWith(commentaryPrefix)
    ) {
      lastCommentarySeq = Math.max(lastCommentarySeq, event.sequence);
    }
  }

  const commands = scheduledCommandsByKey(aggregate);
  const workspaceKey = aggregate.turn?.workspaceKey || "";
  const hasPriorCommentary = lastCommentarySeq >= 0;
  let latestMilestoneSeq = -1;
  const distinctSourcesSince = new Set<string>();
  const distinctMutationPathsSince = new Set<string>();
  const mutationGroupsSince = new Set<string>();

  for (const event of runEvents) {
    if (event.sequence <= lastCommentarySeq) continue;
    const markMilestone = () => {
      latestMilestoneSeq = Math.max(latestMilestoneSeq, event.sequence);
    };

    if (event.type === "phase.changed") {
      if (event.phase === "acting" || event.phase === "validating") {
        markMilestone();
      }
      continue;
    }

    if (event.type === "guidance.admitted") {
      markMilestone();
      continue;
    }

    if (event.type === "subagent.completed") {
      if (event.status === "completed" || event.status === "degraded" || event.status === "failed") {
        markMilestone();
      }
      continue;
    }

    if (event.type === "validation.completed") {
      if (!event.reusedValidationEventId) {
        markMilestone();
      }
      continue;
    }

    if (
      event.type === "observation.recorded" &&
      !hasPriorCommentary &&
      distinctMutationPathsSince.size === 0 &&
      !INTERNAL_OBSERVATION_IDS.has(event.evidence.id) &&
      event.evidence.kind === "source" &&
      event.evidence.version &&
      event.evidence.target
    ) {
      const target = normalizeWorkspaceRelativePath(event.evidence.target, workspaceKey);
      if (target) {
        const previousSize = distinctSourcesSince.size;
        distinctSourcesSince.add(target);
        if (previousSize < 4 && distinctSourcesSince.size >= 4) {
          markMilestone();
        }
      }
      continue;
    }

    if (event.type !== "tool.completed" || event.receiptOrigin === "replayed") continue;

    if (
      isIsolatedTestAttempt(event) &&
      event.status === "succeeded" &&
      event.isolatedTest.outcome === "output_matched"
    ) {
      markMilestone();
      continue;
    }

    const command = commands.get(event.idempotencyKey);
    if (
      event.status === "succeeded" &&
      command?.kind === "execute_tool" &&
      command.payload.toolName === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME &&
      hasCompletedTaskUpdate(event.modelContent, command.payload.arguments)
    ) {
      markMilestone();
      continue;
    }

    if (event.status === "succeeded" && event.effectKind === "workspace_change") {
      for (const item of event.evidence) {
        if (item.kind !== "mutation" || !item.target) continue;
        const relativePath = normalizeWorkspaceRelativePath(item.target, workspaceKey);
        if (!relativePath || distinctMutationPathsSince.has(relativePath)) continue;
        const group = moduleGroupForPath(relativePath);
        const groupIsNew = !mutationGroupsSince.has(group);
        const hadExistingGroup = mutationGroupsSince.size > 0;
        distinctMutationPathsSince.add(relativePath);
        mutationGroupsSince.add(group);
        if (
          distinctMutationPathsSince.size % 3 === 0 ||
          (groupIsNew && hadExistingGroup && distinctMutationPathsSince.size >= 2)
        ) {
          markMilestone();
        }
      }
      continue;
    }

    if (
      !hasPriorCommentary &&
      distinctMutationPathsSince.size === 0 &&
      event.status === "succeeded"
    ) {
      const previousSize = distinctSourcesSince.size;
      for (const item of event.evidence) {
        if (item.kind !== "source" || !item.version || !item.target) continue;
        const target = normalizeWorkspaceRelativePath(item.target, workspaceKey);
        if (target) distinctSourcesSince.add(target);
      }
      if (previousSize < 4 && distinctSourcesSince.size >= 4) {
        markMilestone();
      }
    }
  }

  if (latestMilestoneSeq < 0) return false;
  const providerTurnsAfterMilestone = runEvents.filter(
    (event) => event.type === "provider.responded" && event.sequence > latestMilestoneSeq,
  ).length;
  return providerTurnsAfterMilestone <= 1;
}
