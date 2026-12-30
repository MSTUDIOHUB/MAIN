import {
  runtimeV2SubagentModelHandle,
  type RuntimeV2Command,
  type RuntimeV2SubagentJob,
  type SchedulerPort,
} from "../../lib/runtime";
import { attachFailureReasonCode } from "../../lib/workspaceToolFailure";
import { upsertRuntimeV2ContextAnchor } from "./executionProviderAnchors";
import { closeCollaborationToolCall } from "./executionSchedulerAdmission";
import {
  commitRuntimeV2StagedChildBatch,
  type RuntimeV2ChildMutationCommitResult,
} from "./executionSubagentMutation";
import type {
  RuntimeV2ChildResult,
  RuntimeV2ExecutionPortsInput,
} from "./executionTypes";

export const SUBAGENT_WAIT_NO_ACTIVE_RESPONSE =
  "SUBAGENT_WAIT_NO_ACTIVE: All spawned subagents have already completed and been joined above. No active subagents remain; do not call wait_subagents again. Continue directly or conclude.";

export { recordRuntimeV2JoinedChildAnchor } from "./executionSubagentHandoff";

/** Close an explicit wait_subagents call when no active children remain. */
export function closeNoActiveSubagentWaitCall(
  input: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
): void {
  closeCollaborationToolCall(input, command, SUBAGENT_WAIT_NO_ACTIVE_RESPONSE);
}

/** Close an explicit wait_subagents call when every requested handle already settled. */
export function closeAlreadySettledSubagentWaitCall(
  input: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  settledJobs: readonly RuntimeV2SubagentJob[],
): void {
  const handles = settledJobs
    .map((job) => `${runtimeV2SubagentModelHandle(job)} (${job.status})`)
    .join(", ");
  closeCollaborationToolCall(
    input,
    command,
    `SUBAGENT_WAIT_ALREADY_SETTLED: Requested subagent handle(s) have already settled and been collected above: ${handles}. Do not call wait_subagents again for these handle(s); use their delivered results above and continue directly.`,
  );
}

/** Handle an explicit wait_subagents request that resolved to zero active children. */
export function handleEmptyRuntimeV2SubagentWait(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly runSubagents: readonly RuntimeV2SubagentJob[];
  readonly runSubagentIds: ReadonlySet<string>;
  readonly requestedJobIds: readonly string[];
}): void {
  const { ports, command, runSubagents, runSubagentIds, requestedJobIds } = input;
  const alreadySettledJobIds = Array.isArray(command.payload.alreadySettledJobIds)
    ? command.payload.alreadySettledJobIds
        .map((value) => String(value || "").trim())
        .filter((jobId) => !!jobId && runSubagentIds.has(jobId))
    : [];
  const rawUnresolvedJobIds = command.payload.unresolvedJobIds;
  const hasUnresolvedList = Array.isArray(rawUnresolvedJobIds);
  const unresolvedJobIds = hasUnresolvedList
    ? rawUnresolvedJobIds
        .map((value) => String(value || "").trim())
        .filter(Boolean)
    : [];
  if (
    alreadySettledJobIds.length > 0 &&
    unresolvedJobIds.length === 0 &&
    (hasUnresolvedList || alreadySettledJobIds.length >= requestedJobIds.length)
  ) {
    const settledJobs = alreadySettledJobIds
      .map((jobId) => runSubagents.find((job) => job.id === jobId))
      .filter((job): job is RuntimeV2SubagentJob => Boolean(job));
    closeAlreadySettledSubagentWaitCall(ports, command, settledJobs);
    ports.logStoreEvent("runtime_v2_subagent_wait_already_settled", {
      turnId: command.run.turnId, runId: command.run.runId, requestedJobIds, alreadySettledJobIds,
    });
    return;
  }
  const activeTaskHandles = runSubagents
    .filter((job) => job.status === "queued" || job.status === "running")
    .map(runtimeV2SubagentModelHandle);
  const detail = `wait_subagents did not match an active child task handle: ${requestedJobIds.join(", ")}. Active handles: ${activeTaskHandles.join(", ") || "none"}.`;
  ports.logStoreEvent("runtime_v2_subagent_reference_rejected", {
    turnId: command.run.turnId, runId: command.run.runId, requestedJobIds, activeTaskHandles,
  });
  closeCollaborationToolCall(ports, command, `SUBAGENT_WAIT_REJECTED [code=subagent_wait_handle_not_found]: ${detail} Continue independent parent work.`);
  throw attachFailureReasonCode(new Error(detail), "subagent_wait_handle_not_found");
}

/** Write the batch-level settled summary anchor when all children in the Run have settled. */
export function writeRuntimeV2SettledBatchAnchor(
  live: RuntimeV2ExecutionPortsInput["live"],
  allObservedJobs: readonly RuntimeV2SubagentJob[],
  batchCount: number,
): void {
  const settledJobs = allObservedJobs.filter((job) =>
    job.status !== "queued" && job.status !== "running"
  );
  const completedCount = settledJobs.filter((job) => job.status === "completed").length;
  const degradedCount = settledJobs.filter((job) => job.status === "degraded").length;
  const otherSettledCount = settledJobs.length - completedCount - degradedCount;
  const settledHandles = settledJobs.map((job) => {
    const handle = runtimeV2SubagentModelHandle(job);
    const pathSuffix = job.allowedPaths.length > 0 ? ` [${job.allowedPaths.join(", ")}]` : "";
    return `${handle}${pathSuffix}: ${job.status}`;
  });
  upsertRuntimeV2ContextAnchor(live, {
    key: "subagent-batch-settled",
    content: [
      `Total settled subagents: ${settledJobs.length} (completed: ${completedCount}, degraded: ${degradedCount}${
        otherSettledCount > 0 ? `, failed/canceled: ${otherSettledCount}` : ""
      }).`,
      `Joined in this batch: ${batchCount}.`,
      `Task IDs: ${settledHandles.join("; ")}.`,
      "No active subagents remain; do NOT call wait_subagents again. Continue directly from the delivered child results or conclude.",
    ].join("\n"),
  });
}

/** Format joined child summaries for the parent's wait_subagents tool result. */
export function formatRuntimeV2SubagentJoinResults(
  childSections: readonly string[],
  observedJobs: readonly RuntimeV2SubagentJob[],
  remainingActiveJobs: readonly RuntimeV2SubagentJob[] = [],
): string {
  return [
    "SUBAGENT_RESULTS",
    ...childSections,
    observedJobs.some((job) => job.status !== "completed")
      ? "One or more child tasks did not complete. Continue the objective directly using any retained evidence."
      : "",
    remainingActiveJobs.length > 0
      ? `Still running in background (${remainingActiveJobs.length}): ${remainingActiveJobs
          .map((job) => `${runtimeV2SubagentModelHandle(job)}${job.allowedPaths.length ? ` [${job.allowedPaths.join(", ")}]` : ""}`)
          .join(", ")}. Continue independent work or call wait_subagents when ready.`
      : "",
  ].filter(Boolean).join("\n");
}

function invalidateUnconfirmedCommit(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  job: RuntimeV2SubagentJob,
  targets: readonly string[],
): void {
  ports.live.mutationSourceCoverageByToolCallId.clear();
  ports.live.latestProviderRequestSourceCoverage = [];
  ports.logStoreEvent("runtime_v2_subagent_mutation_unconfirmed", {
    turnId: command.run.turnId,
    runId: command.run.runId,
    jobId: job.id,
    targets: [...new Set(targets)],
  });
}

/** A recovered join has no process-local transaction. It may have changed disk
 * before losing its receipt, so never replay it or certify unchanged files. */
export function missingRuntimeV2ChildResult(
  ports: RuntimeV2ExecutionPortsInput,
  command: RuntimeV2Command,
  job: RuntimeV2SubagentJob,
): RuntimeV2ChildResult {
  const writer = job.accessMode === "write";
  if (writer) invalidateUnconfirmedCommit(ports, command, job, job.allowedPaths);
  const english = ports.context.phaseLanguage === "en";
  const summary = writer
    ? english
      ? `The interrupted child commit could not be confirmed. Check each file before continuing. Targets: ${JSON.stringify(job.allowedPaths)}`
      : `子任务中断，无法确认提交结果。请先核对每个目标文件的当前内容，再继续处理。目标文件为 ${JSON.stringify(job.allowedPaths)}`
    : english
      ? "The child request was interrupted by a restart. Continue with the available parent evidence."
      : "子智能体请求在进程重启后无法继续。已结束该子任务并保留父任务证据。";
  return { job, status: "failed", summary, report: null, inheritedEvidence: [], evidence: [] };
}

/** Revalidate one child's staged changes without losing settled sibling receipts. */
export async function commitCompletedRuntimeV2ChildTransaction(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: Parameters<SchedulerPort["execute"]>[0]["command"];
  readonly result: RuntimeV2ChildResult;
  readonly signal: AbortSignal;
}): Promise<RuntimeV2ChildResult> {
  const staged = input.result.stagedMutations || [];
  if (
    input.result.status !== "completed" ||
    input.result.job.taskKind !== "implement" ||
    input.result.job.accessMode !== "write"
  ) {
    return input.result;
  }
  if (staged.length === 0) {
    return {
      ...input.result,
      status: input.result.evidence.length > 0 ? "degraded" : "failed",
      summary:
        "实现子任务没有形成可提交的修改暂存；未改变工作区，父线程继续接管。",
      report: null,
      evidence: input.result.evidence,
      stagedMutations: [],
    };
  }
  const stagedIds = new Set(staged.map((item) => item.evidenceId));
  const retained = input.result.evidence.filter((evidence) => !stagedIds.has(evidence.id));
  let commit: RuntimeV2ChildMutationCommitResult;
  try {
    commit = await commitRuntimeV2StagedChildBatch({
      ports: input.ports,
      parentCommand: input.command,
      job: input.result.job,
      stagedList: staged,
      signal: input.signal,
    });
  } catch {
    // A write can throw after changing disk. Invalidate old source leases and
    // return a failed child so the join can still publish confirmed changes.
    invalidateUnconfirmedCommit(input.ports, input.command, input.result.job, staged.flatMap((item) => item.targets));
    return {
      ...input.result,
      status: "failed",
      summary: input.ports.context.phaseLanguage === "en"
        ? "The child commit failed. Check the current contents of every assigned file before continuing or retrying."
        : "实现子任务提交失败，实际写入结果尚未确认。父线程需先复核各目标文件的当前内容，再继续处理。",
      report: null,
      evidence: retained,
      stagedMutations: [],
    };
  }
  if (!commit.committed) {
    input.ports.logStoreEvent("runtime_v2_subagent_mutation_discarded", {
      turnId: input.command.run.turnId,
      runId: input.command.run.runId,
      jobId: input.result.job.id,
      reason: commit.message,
      targets: [...new Set(staged.flatMap((item) => item.targets))],
    });
    return {
      ...input.result,
      status: retained.length > 0 ? "degraded" : "failed",
      summary: `实现子任务的暂存修改未提交：${commit.message} 工作区未因该事务改变，父线程继续接管。`,
      report: null,
      evidence: retained,
      stagedMutations: [],
    };
  }
  return {
    ...input.result,
    evidence: [...retained, ...commit.evidence],
    stagedMutations: [],
  };
}
