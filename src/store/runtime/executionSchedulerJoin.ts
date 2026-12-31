import {
  deriveRuntimeV2SubagentConcurrency,
  runtimeV2SubagentCitationPrefix,
  type RuntimeV2Command,
  type RuntimeV2EventDraft,
  type RuntimeV2SubagentJob,
} from "../../lib/runtime";
import { promoteModelLaneSubagentDependency } from "../../lib/modelLaneCoordinator";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { verifyAutomaticReviewResult } from "./executionAutomaticReview";
import { closeCollaborationToolCall } from "./executionSchedulerAdmission";
import { deferredSubagentWaitReceipt } from "./executionSubagentHandoff";
import {
  closeNoActiveSubagentWaitCall,
  commitCompletedRuntimeV2ChildTransaction,
  formatRuntimeV2SubagentJoinResults,
  handleEmptyRuntimeV2SubagentWait,
  missingRuntimeV2ChildResult,
  recordRuntimeV2JoinedChildAnchor,
  writeRuntimeV2SettledBatchAnchor,
} from "./executionSubagentJoin";
import { runtimeV2ParentOverlapDiagnostics } from "./executionSubagentOverlap";
import type { RuntimeV2ChildResult, RuntimeV2ExecutionPortsInput } from "./executionTypes";

/** Resolve `join_subagents`: promote wait targets, optionally cancel unused proactive jobs, settle results, and emit join events. */
export async function executeRuntimeV2JoinSubagents(params: {
  readonly input: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly signal: AbortSignal;
  readonly runSubagents: readonly RuntimeV2SubagentJob[];
  readonly scheduledSubagents?: readonly RuntimeV2SubagentJob[];
}): Promise<RuntimeV2EventDraft[]> {
  const { input, command, signal, runSubagents, scheduledSubagents } = params;
  const { deferredJobIds, parentTask } = command.payload;
  if (
    Array.isArray(deferredJobIds) &&
    deferredJobIds.length &&
    parentTask &&
    typeof parentTask === "object" &&
    "id" in parentTask
  ) {
    closeCollaborationToolCall(input, command, deferredSubagentWaitReceipt(parentTask));
    input.logStoreEvent("runtime_v2_subagent_wait_deferred", {
      turnId: command.run.turnId,
      runId: command.run.runId,
      jobIds: deferredJobIds,
      taskId: parentTask.id,
    });
    return [];
  }
  if (command.payload.optionalJoinRejected === true) {
    const detail = "Specify the optional child handle and the parent action that needs its deliverable. Continue independent work until then.";
    closeCollaborationToolCall(input, command, `SUBAGENT_WAIT_REJECTED [code=subagent_optional_dependency_required]: ${detail}`);
    input.logStoreEvent("runtime_v2_subagent_reference_rejected", {
      turnId: command.run.turnId,
      runId: command.run.runId,
      reason: "optional_dependency_required",
    });
    return [];
  }
  const runSubagentIds = new Set(runSubagents.map((job) => job.id));
  const jobIds = Array.isArray(command.payload.jobIds)
    ? command.payload.jobIds.map((value) => String(value || "")).filter((jobId) => !!jobId && runSubagentIds.has(jobId))
    : [];
  const requestedJobIds = Array.isArray(command.payload.requestedJobIds)
    ? command.payload.requestedJobIds.map((value) => String(value || "").trim()).filter(Boolean)
    : [];
  const automaticJoinReason = typeof command.payload.automaticJoinReason === "string" ? command.payload.automaticJoinReason : "";
  if (requestedJobIds.length > 0 && jobIds.length === 0) {
    handleEmptyRuntimeV2SubagentWait({
      ports: input,
      command,
      runSubagents,
      runSubagentIds,
      requestedJobIds,
    });
    return [];
  }
  const hasToolCallId = typeof command.payload.toolCallId === "string" && command.payload.toolCallId.trim().length > 0;
  if (hasToolCallId && jobIds.length === 0 && requestedJobIds.length === 0) {
    closeNoActiveSubagentWaitCall(input, command);
    return [];
  }
  const finishReviews =
    command.payload.finalJoin === true &&
    command.payload.finishActiveReviews === true &&
    command.payload.cancelUnusedProactive !== true &&
    input.context.readOnlyStrategy === "analyze" &&
    input.context.turnInputContextSignals?.subagentPreference === "preferred" &&
    !signal.aborted;
  const joiningReview = (job: RuntimeV2SubagentJob) =>
    finishReviews &&
    job.accessMode === "read" &&
    job.taskKind === "review" &&
    job.proactiveKey &&
    job.status === "running" &&
    input.live.childTelemetry.get(job.id)?.firstTokenAt != null;
  if (jobIds.length > 0) {
    for (const job of runSubagents) {
      if (
        !jobIds.includes(job.id) ||
        !(
          joiningReview(job) ||
          (hasToolCallId && job.proactiveKey) ||
          (job.accessMode === "write" && !job.sourceToolCallId)
        )
      ) {
        continue;
      }
      const telemetry = input.live.childTelemetry.get(job.id);
      if (telemetry) telemetry.dependencyRequired = true;
      promoteModelLaneSubagentDependency(job.parentRunId, job.id);
    }
    if (automaticJoinReason) {
      input.logStoreEvent("runtime_v2_subagent_auto_join", {
        turnId: command.run.turnId,
        runId: command.run.runId,
        jobIds,
        reason: automaticJoinReason,
      });
    }
    input.logStoreEvent("runtime_v2_subagent_wait_requested", {
      turnId: command.run.turnId,
      runId: command.run.runId,
      jobIds,
      finalJoin: command.payload.finalJoin === true,
      automaticJoinReason: automaticJoinReason || null,
    });
  }
  if (
    command.payload.cancelUnusedProactive === true ||
    (command.payload.finalJoin === true && !command.payload.automaticJoinReason && !command.payload.toolCallId)
  ) {
    for (const job of runSubagents) {
      if (
        job.proactiveKey &&
        jobIds.includes(job.id) &&
        !joiningReview(job) &&
        input.live.childTelemetry.get(job.id)?.closedAt == null
      ) {
        input.live.childAbortControllers.get(job.id)?.abort("optional_collaboration_no_longer_needed");
      }
    }
  }
  const waitAny =
    command.payload.waitMode === "any" &&
    command.payload.finalJoin !== true &&
    !automaticJoinReason &&
    jobIds.length > 1;
  const resolveJobPromises = async (): Promise<readonly (RuntimeV2ChildResult | null)[]> => {
    if (!waitAny) {
      return Promise.all(
        jobIds.map(async (jobId) => {
          const promise = input.live.childRuns.get(jobId);
          if (promise) return await promise;
          const job = runSubagents.find((candidate) => candidate.id === jobId);
          return job ? missingRuntimeV2ChildResult(input, command, job) : null;
        }),
      );
    }
    const settledByJobId = new Map<string, RuntimeV2ChildResult | null>();
    const racePromises: Array<Promise<string>> = [];
    for (const jobId of jobIds) {
      const promise = input.live.childRuns.get(jobId);
      if (!promise) {
        const job = runSubagents.find((candidate) => candidate.id === jobId);
        settledByJobId.set(jobId, job ? missingRuntimeV2ChildResult(input, command, job) : null);
        continue;
      }
      racePromises.push(
        promise.then((value) => {
          settledByJobId.set(jobId, value);
          return jobId;
        }),
      );
    }
    if (settledByJobId.size === 0 && racePromises.length > 0) {
      await Promise.race(racePromises);
      await Promise.resolve();
    }
    return jobIds
      .filter((jobId) => settledByJobId.has(jobId))
      .map((jobId) => settledByJobId.get(jobId) ?? null);
  };
  const rawResults = await resolveJobPromises();
  const results: Array<RuntimeV2ChildResult | null> = [];
  for (const result of rawResults) {
    if (!result) {
      results.push(null);
      continue;
    }
    try {
      const verified = await verifyAutomaticReviewResult(input, result);
      results.push(await commitCompletedRuntimeV2ChildTransaction({ ports: input, command, result: verified, signal }));
    } finally {
      input.live.childWriteScopes.delete(result.job.id);
    }
  }
  const events: RuntimeV2EventDraft[] = [];
  const observedJobs: RuntimeV2SubagentJob[] = [];
  const childSections: string[] = [];
  const aggregate = aggregateForCurrentTurn(input);
  for (const result of results) {
    if (!result) continue;
    const committedJob = runSubagents.find((job) => job.id === result.job.id);
    const telemetry = input.live.childTelemetry.get(result.job.id);
    if (committedJob?.status === "queued") {
      events.push({ type: "subagent.telemetry", run: command.run, telemetry: { jobId: result.job.id, phase: "request_opened", at: input.now() } });
    }
    if (telemetry && telemetry.firstTokenAt !== null) {
      events.push({ type: "subagent.telemetry", run: command.run, telemetry: { jobId: result.job.id, phase: "first_token", at: telemetry.firstTokenAt } });
    }
    events.push({ type: "subagent.telemetry", run: command.run, telemetry: { jobId: result.job.id, phase: "closed", at: telemetry?.closedAt || input.now() } });
    const interruption = {
      ...(result.resourceInterruption ? { resourceInterruption: result.resourceInterruption } : {}),
      ...(result.resourceInterruptionReason ? { resourceInterruptionReason: result.resourceInterruptionReason } : {}),
    };
    events.push({
      type: "subagent.completed",
      run: command.run,
      jobId: result.job.id,
      status: result.status,
      ...interruption,
      summary: result.summary,
      ...(result.inheritedEvidence.length > 0 ? { inheritedEvidence: result.inheritedEvidence } : {}),
      evidence: result.evidence,
      ...(result.report ? { report: result.report } : {}),
    });
    observedJobs.push({
      ...result.job,
      status: result.status,
      firstTokenAt: telemetry?.firstTokenAt || null,
      closedAt: telemetry?.closedAt || input.now(),
      summary: result.summary,
      report: result.report,
    });
    const handoff = recordRuntimeV2JoinedChildAnchor(
      input.live,
      result,
      input.context?.readOnlyStrategy === "analyze",
      runtimeV2SubagentCitationPrefix(scheduledSubagents || [], result.job),
      aggregate,
    );
    childSections.push(handoff.toolContent);
    if (handoff.delivered) {
      events.push({
        type: "subagent.handoff_delivered",
        run: command.run,
        jobId: result.job.id,
        contextEntryId: handoff.contextEntryId,
        evidenceIds: handoff.evidenceIds,
        ...(handoff.citationPrefix ? { citationPrefix: handoff.citationPrefix } : {}),
      });
    }
    input.logStoreEvent("runtime_v2_subagent_joined", {
      turnId: command.run.turnId,
      runId: command.run.runId,
      jobId: result.job.id,
      status: result.status,
      ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
      ...interruption,
      firstTokenAt: telemetry?.firstTokenAt || null,
      closedAt: telemetry?.closedAt || null,
      evidenceTargets: result.evidence.map((evidence) => evidence.target),
      structuredReport: !!result.report,
    });
    input.live.childProgress?.get(result.job.id)?.();
    input.live.childRuns.delete(result.job.id);
  }
  const observedById = new Map(observedJobs.map((job) => [job.id, job]));
  const allObservedJobs = (aggregate?.subagents || [])
    .filter((job) => job.parentRunId === command.run.runId)
    .map((job) => observedById.get(job.id) || job);
  for (const job of observedJobs) {
    if (!allObservedJobs.some((candidate) => candidate.id === job.id)) allObservedJobs.push(job);
  }
  const concurrency = deriveRuntimeV2SubagentConcurrency(allObservedJobs);
  const overlapDiagnostics = runtimeV2ParentOverlapDiagnostics({ jobs: allObservedJobs, aggregate, measuredAt: input.now() });
  const remainingActiveJobs = allObservedJobs.filter((job) => job.status === "queued" || job.status === "running");
  if (command.idempotencyKey) {
    events.unshift({
      type: "command.completed",
      run: command.run,
      idempotencyKey: command.idempotencyKey,
      status: "succeeded",
      settledJobIds: observedJobs.map((job) => job.id),
      ...(remainingActiveJobs.length > 0
        ? { remainingActiveJobIds: remainingActiveJobs.map((job) => job.id) }
        : {}),
    });
  }
  input.logStoreEvent("runtime_v2_subagent_batch_joined", {
    turnId: command.run.turnId,
    runId: command.run.runId,
    jobCount: observedJobs.length,
    waitMode: waitAny ? "any" : "all",
    remainingActiveCount: remainingActiveJobs.length,
    peakInFlight: concurrency.peakInFlight,
    hasRequestOverlap: concurrency.hasRequestOverlap,
    ...overlapDiagnostics,
  });
  if (!hasToolCallId && observedJobs.length > 0 && remainingActiveJobs.length === 0) {
    writeRuntimeV2SettledBatchAnchor(input.live, allObservedJobs, observedJobs.length);
  }
  closeCollaborationToolCall(
    input,
    command,
    formatRuntimeV2SubagentJoinResults(childSections, observedJobs, remainingActiveJobs),
  );
  return events;
}
