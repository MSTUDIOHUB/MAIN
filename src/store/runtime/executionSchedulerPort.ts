import {
  automaticReviewAdmission,
  isAutomaticReview,
  reviewDispatchFailure,
  verifyAutomaticReviewResult,
} from "./executionAutomaticReview";
import { nextAutomaticSubagent } from "../../lib/runtime/automaticSubagents";
import {
  authorizeRuntimeV2WriteDelegation,
  deriveRuntimeV2SubagentConcurrency,
  runtimeV2SubagentScopeFits,
  runtimeV2SubagentCitationPrefix,
  runtimeV2SubagentModelHandle,
  runtimeV2JobMatchesSchedule,
  runtimeV2OfferedReadSources,
  scheduleRuntimeV2Subagents,
  type RuntimeV2EventDraft,
  type RuntimeV2Command,
  type RuntimeV2SubagentJob,
  type SchedulerPort,
} from "../../lib/runtime";
import type { RuntimeV2ExecutionPortsInput } from "./executionContext";
import { attachFailureReasonCode, readFailureReasonCode } from "../../lib/workspaceToolFailure";
import {
  aggregateForCurrentTurn,
  approvedPlanForCurrentTurn,
} from "./executionAggregate";
import { assertRuntimeV2SubagentScheduleRunway, closeCollaborationToolCall, optionalDelegationFeedback } from "./executionSchedulerAdmission";
import { runtimeV2ModelSelectedSubagentCandidate, runtimeV2SubagentCapacityFromCommand } from "./executionSubagentCandidate";
import { startRuntimeV2Child } from "./executionSubagentRunner";
import { deferredSubagentWaitReceipt, startedSubagentReceipt } from "./executionSubagentHandoff";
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
import { directExecuteScopeForSubagent } from "./executionSubagentStaging";
import type { RuntimeV2ChildResult } from "./executionTypes";
import { ensureFreshModelLaneMemorySnapshot, getModelLaneMemoryHeadroomHold, promoteModelLaneSubagentDependency } from "../../lib/modelLaneCoordinator";
import { canonicalJson } from "../../lib/canonicalJson";
import { resolveSubagentCapacityPolicy } from "../../lib/subagents";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import { defaultReadWorkspaceFileVersion, probeWorkspaceFilePresence } from "./sessionSourceCarryover";

function fallbackScheduleScopeKey(command: Parameters<NonNullable<SchedulerPort["prepareSchedule"]>>[0]["command"]): string {
  const args = command.payload.arguments && typeof command.payload.arguments === "object" && !Array.isArray(command.payload.arguments)
    ? command.payload.arguments as Record<string, unknown>
    : {};
  return (typeof args.task_key === "string" && args.task_key.trim().slice(0, 256)) ||
    (typeof command.payload.toolCallId === "string" && command.payload.toolCallId.trim().slice(0, 256)) ||
    command.idempotencyKey.slice(0, 256);
}

export function createRuntimeV2SchedulerPort(input: RuntimeV2ExecutionPortsInput): SchedulerPort {
  const checkedSourceScopes = new Set<string>();
  const admitTask = (command: RuntimeV2Command) => {
    const state = aggregateForCurrentTurn(input);
    if (!state || input.context.turnInputContextSignals?.subagentPreference !== "preferred" ||
        canonicalJson(state.run?.identity ?? null) !== canonicalJson(command.run) ||
        state.turn.workspaceKey !== input.context.runWorkspace || command.payload.toolCallId) return;
    const policy = resolveSubagentCapacityPolicy(input.get().config);
    const capacity = Math.min(policy.maxConcurrentChildren ?? policy.maxActiveRequests, runtimeV2SubagentCapacityFromCommand(command));
    if (policy.modelRequestMode !== "parallel") return;
    const task = nextAutomaticSubagent(state, capacity, command.idempotencyKey);
    if (!task || task.automaticTaskKey !== command.payload.automaticTaskKey ||
        canonicalJson(task.reviewVersions ?? null) !== canonicalJson(command.payload.reviewVersions ?? null) ||
        canonicalJson(task.arguments) !== canonicalJson(command.payload.arguments ?? null)) return;
    return capacity;
  };
  const closeUnopenedJob = (
    command: RuntimeV2Command, job: RuntimeV2SubagentJob, summary: string, status: "canceled" | "failed" = "canceled",
  ): RuntimeV2EventDraft[] => [
    ...(job.status === "running" && job.closedAt === null
      ? [{ type: "subagent.telemetry" as const, run: command.run, telemetry: { jobId: job.id, phase: "closed" as const, at: input.now() } }]
      : []),
    { type: "subagent.completed", run: command.run, jobId: job.id, status, summary, evidence: [] },
  ];
  const cancelUnopenedJobs = (command: RuntimeV2Command, jobs: readonly RuntimeV2SubagentJob[], summary: string) =>
    jobs.flatMap(job => closeUnopenedJob(command, job, summary));

  const sourceScopeCurrent = async (command: RuntimeV2Command): Promise<boolean> => {
    const scope = command.payload.optionalSourceVersions;
    const aggregate = aggregateForCurrentTurn(input);
    const workspace = aggregate?.turn.workspaceKey;
    if (!workspace || aggregate.run?.identity.runId !== command.run.runId ||
        aggregate.objective.capabilityRestrictions?.includes("workspace_read") ||
        aggregate.objective.approvalRequiredCapabilities?.includes("workspace_read") ||
        !Array.isArray(scope) || !scope.length) return false;
    const args = command.payload.arguments as Record<string, unknown> | undefined;
    const scopes = [args?.allowed_paths, args?.parent_paths].map(value =>
      typeof value === "string" ? value.split("\n") : []);
    if (scopes.some(paths => !runtimeV2SubagentScopeFits(paths))) return false;
    const paths = [...new Set(scopes.flat())];
    if (scope.length > paths.length || !paths.every(path => normalizeValidationWorkspaceCwd(path, workspace) === path)) return false;
    if (paths.length !== scope.length) {
      const offered = runtimeV2OfferedReadSources(aggregate, command.payload.toolCallId, paths);
      if (args?.access_mode !== "read" || offered.length !== scope.length || !offered.every(item =>
        scope.some(entry => entry?.path === item.path && entry.id === item.id))) return false;
    }
    const versionByPath = new Map<string, string>();
    for (const entry of scope) {
      if (!entry || !paths.includes(entry.path) || versionByPath.has(entry.path) ||
          typeof entry.version !== "string" || !/^sha256-[a-f0-9]{64}$/.test(entry.version) ||
          !aggregate.evidence.some(evidence => evidence.kind === "source" && evidence.id === entry.id &&
            evidence.version === entry.version && normalizeValidationWorkspaceCwd(evidence.target, workspace) === entry.path)) return false;
      versionByPath.set(entry.path, entry.version);
    }
    for (const [path, version] of versionByPath) {
      if (await defaultReadWorkspaceFileVersion(path, workspace) !== version) return false;
    }
    return true;
  };
  const rejectOptional = (command: Parameters<SchedulerPort["execute"]>[0]["command"], reason: string): never => {
    const code = reason === "subagent_path_limit_exceeded" ? reason : "subagent_optional_proposal_rejected";
    const detail = optionalDelegationFeedback(reason, !!command.payload.rejectedPlanDelegationOfferKey);
    closeCollaborationToolCall(input, command, `SUBAGENT_SCHEDULE_REJECTED [code=${code}] [reason=${reason}]: ${detail}`);
    input.logStoreEvent("runtime_v2_subagent_schedule_rejected", {
      turnId: command.run.turnId, runId: command.run.runId, reason, reasonCode: code,
    });
    throw attachFailureReasonCode(new Error(detail), code);
  };
  return {
    async prepareSchedule({ command }) {
      if (command.kind !== "schedule_subagents") return null;
      const automaticReview = isAutomaticReview(command);
      const scheduledTask = command.payload.automaticTaskKey !== undefined;
      if (!scheduledTask && !automaticReview && command.payload.proactiveKey && !command.payload.toolCallId) return null;
      const taskCapacity = scheduledTask
        ? await (async () => {
            await ensureFreshModelLaneMemorySnapshot(input.get().config);
            if (!command.payload.toolCallId && getModelLaneMemoryHeadroomHold(input.get().config)) {
              rejectOptional(command, "memory_pressure_constrained");
            }
            return admitTask(command);
          })()
        : undefined;
      if (scheduledTask && !taskCapacity) rejectOptional(command, "automatic_task_unavailable");
      if (typeof command.payload.optionalDelegationRejected === "string") rejectOptional(command, command.payload.optionalDelegationRejected);
      assertRuntimeV2SubagentScheduleRunway(input, command);
      const automatic = automaticReview
        ? await (async () => {
            await ensureFreshModelLaneMemorySnapshot(input.get().config);
            if (!command.payload.toolCallId && getModelLaneMemoryHeadroomHold(input.get().config)) {
              rejectOptional(command, "memory_pressure_constrained");
            }
            return automaticReviewAdmission(input, command);
          })()
        : undefined;
      if (automaticReview && !automatic) rejectOptional(command, "automatic_review_unavailable");
      const existingJobs = (aggregateForCurrentTurn(input)?.subagents || []).filter((job) =>
        job.parentRunId === command.run.runId
      );
      const requestCapacity = taskCapacity ?? automatic?.capacity ?? runtimeV2SubagentCapacityFromCommand(command);
      if ((command.payload.proactiveKey || command.payload.optionalImplementation) &&
          existingJobs.filter(job => job.status === "queued" || job.status === "running").length >= requestCapacity) {
        rejectOptional(command, "slots_in_use");
      }
      if (requestCapacity <= 0) {
        const detail = "The current provider lane does not admit child requests. Continue the parent task directly.";
        closeCollaborationToolCall(input, command, `SUBAGENT_SCHEDULE_REJECTED [code=subagent_capacity_unavailable]: ${detail}`);
        input.logStoreEvent("runtime_v2_subagent_schedule_rejected", {
          turnId: command.run.turnId, runId: command.run.runId,
          reason: "child_request_capacity_unavailable", requestCapacity,
        });
        throw attachFailureReasonCode(new Error(detail), "subagent_capacity_unavailable");
      }
      const hasSourceScope = command.payload.optionalSourceVersions !== undefined;
      if (hasSourceScope && !await sourceScopeCurrent(command)) rejectOptional(command, "stale_source_evidence");
      let candidateScopeKey = fallbackScheduleScopeKey(command);
      let decision;
      try {
        const candidate = automatic && !command.payload.toolCallId ? automatic.candidate : {
          ...runtimeV2ModelSelectedSubagentCandidate(command),
          ...(automatic ? { scheduleOrigin: automatic.candidate.scheduleOrigin } : {}),
        };
        if (automatic?.proof && (candidate.taskKind !== "review" || candidate.scopeKey !== automatic.candidate.scopeKey ||
            candidate.allowedPaths.length !== 1 || candidate.allowedPaths[0] !== automatic.proof.target)) {
          throw new Error("The selected review must match the committed file and its version.");
        }
        candidateScopeKey = candidate.scopeKey;
        const aggregate = aggregateForCurrentTurn(input);
        const workspace = input.context?.runWorkspace || aggregate?.turn.workspaceKey || "";
        if (
          scheduledTask &&
          !command.payload.toolCallId &&
          (candidate.accessMode ?? "read") === "read" &&
          (candidate.taskKind ?? "explore") === "explore" &&
          workspace &&
          candidate.allowedPaths.length > 0
        ) {
          const hasExactNonDeletedEvidence = (targetPath: string): boolean => {
            const normalizedTarget = normalizeValidationWorkspaceCwd(targetPath, workspace);
            if (!normalizedTarget || !aggregate?.evidence.length) return false;
            for (let i = aggregate.evidence.length - 1; i >= 0; i -= 1) {
              const evidence = aggregate.evidence[i]!;
              if (evidence.kind !== "source" && evidence.kind !== "mutation") continue;
              if (normalizeValidationWorkspaceCwd(evidence.target, workspace) !== normalizedTarget) continue;
              return !(typeof evidence.version === "string" && evidence.version.startsWith("deleted"));
            }
            return false;
          };
          const presences = await Promise.all(
            candidate.allowedPaths.map(async (path) =>
              hasExactNonDeletedEvidence(path) ? "present" : await probeWorkspaceFilePresence(path, workspace),
            ),
          );
          if (presences.every((presence) => presence === "missing")) {
            rejectOptional(command, "explore_targets_absent");
          }
        }
        const writeAuth = authorizeRuntimeV2WriteDelegation({
          aggregate,
          optionalImplementation: command.payload.optionalImplementation === true,
          approved: typeof approvedPlanForCurrentTurn === "function" ? approvedPlanForCurrentTurn(input) : null,
          workspace,
          taskKind: candidate.taskKind ?? "explore",
          accessMode: candidate.accessMode ?? "read",
          implementationOperation: candidate.implementationOperation,
          allowedPaths: candidate.allowedPaths,
          activeChildJobs: existingJobs,
          sourceCoverage: input.live.latestProviderRequestSourceCoverage || [],
          directExecuteScope: directExecuteScopeForSubagent(input, candidate.allowedPaths),
        });
        if (!writeAuth.allowed) {
          throw attachFailureReasonCode(new Error(writeAuth.message), "subagent_write_unauthorized");
        }
        decision = scheduleRuntimeV2Subagents({
          parentRun: command.run, candidates: [candidate], existingJobs,
          maxActiveJobs: requestCapacity, requestedAt: input.now(), nextId: input.nextId,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const reasonCode = readFailureReasonCode(error) || "subagent_schedule_failed";
        closeCollaborationToolCall(
          input,
          command,
          `SUBAGENT_SCHEDULE_REJECTED [code=${reasonCode}]: ${reason} If required collaboration is still pending, retry a valid scoped task; otherwise continue the parent task.`,
        );
        input.logStoreEvent("runtime_v2_subagent_schedule_rejected", {
          turnId: command.run.turnId, runId: command.run.runId, reason, reasonCode, scopeKey: candidateScopeKey,
        });
        throw error;
      }
      if (decision.jobs.length !== 1) {
        const detail =
          `The requested child duplicates an existing semantic task ` +
          `or violates the access/scope contract: ${
            decision.rejectedScopeKeys.join(", ") || "invalid scope"
          }. If required collaboration is still pending, delegate a genuinely different task; otherwise continue the parent task.`;
        closeCollaborationToolCall(input, command, `SUBAGENT_SCHEDULE_REJECTED [code=subagent_duplicate_or_overlap]: ${detail}`);
        input.logStoreEvent("runtime_v2_subagent_schedule_rejected", {
          turnId: command.run.turnId,
          runId: command.run.runId,
          rejectedScopeKeys: decision.rejectedScopeKeys,
          activeTaskHandles: existingJobs
            .filter((job) => job.status === "queued" || job.status === "running")
            .map(runtimeV2SubagentModelHandle),
        });
        throw attachFailureReasonCode(new Error(detail), "subagent_duplicate_or_overlap");
      }
      if (hasSourceScope || scheduledTask) checkedSourceScopes.add(command.idempotencyKey);
      return {
        type: "subagents.scheduled",
        run: command.run,
        maxActiveSubagents: requestCapacity,
        jobs: decision.jobs,
      };
    },
    async execute({ command, signal, scheduledSubagents }) {
      const runSubagents = (scheduledSubagents || []).filter((job) => job.parentRunId === command.run.runId);
      if (command.kind === "schedule_subagents") {
        const automaticReview = isAutomaticReview(command);
        const jobs = runSubagents.filter((job) =>
          (job.status === "queued" || job.status === "running") && runtimeV2JobMatchesSchedule(job, command)
        );
        if (command.payload.automaticTaskKey === undefined && !automaticReview && command.payload.proactiveKey && !command.payload.toolCallId) {
          // Reconcile jobs created by the retired automatic scheduler without
          // reopening a provider stream or creating another child identity.
          for (const job of jobs) {
            input.live.childAbortControllers.get(job.id)?.abort("automatic_delegation_retired");
            input.live.childProgress?.get(job.id)?.();
            input.live.childRuns.delete(job.id);
            input.logStoreEvent("runtime_v2_subagent_schedule_rejected", {
              turnId: command.run.turnId, runId: command.run.runId, jobId: job.id, reason: "automatic_delegation_retired",
            });
          }
          return cancelUnopenedJobs(command, jobs, "自动派发的旧子任务已结束。");
        }
        if (jobs.length === 0) {
          closeCollaborationToolCall(
            input,
            command,
            "SUBAGENT_SCHEDULE_REJECTED: no committed child matched this request. If required collaboration is still pending, retry a valid scoped task; otherwise continue the parent task.",
          );
          throw new Error("Runtime scheduler could not resolve the child job committed for this spawn_subagent call.");
        }
        const checkedSourceScope = checkedSourceScopes.delete(command.idempotencyKey);
        const unopenedJobs = jobs.filter(job => !input.live.childRuns.has(job.id));
        // An interrupted dispatch must not relaunch a writer. Read-only jobs
        // may resume under the same parent after checking live capability.
        if (command.payload.automaticTaskKey && unopenedJobs.length && !checkedSourceScope) {
          const state = aggregateForCurrentTurn(input);
          const policy = resolveSubagentCapacityPolicy(input.get().config);
          const current = state?.run?.status === "running" &&
            canonicalJson(state.run.identity) === canonicalJson(command.run) &&
            state.turn.workspaceKey === input.context.runWorkspace &&
            input.context.turnInputContextSignals?.subagentPreference === "preferred" &&
            !state.objective.capabilityRestrictions?.includes("workspace_read") &&
            !state.objective.approvalRequiredCapabilities?.includes("workspace_read") &&
            policy.modelRequestMode === "parallel" && !signal.aborted;
          if (!current || unopenedJobs.some(job => job.accessMode === "write")) {
            return unopenedJobs.flatMap(job => {
              // command.completed precedes the child receipt. If a join was
              // already dispatched, never replay its effects or silently
              // cancel a possibly committed writer on restart.
              if (job.accessMode === "write") {
                input.live.childWriteScopes.delete(job.id);
                if (state?.events.some(event => event.type === "command.scheduled" &&
                    event.command.kind === "join_subagents" && Array.isArray(event.command.payload.jobIds) &&
                    event.command.payload.jobIds.includes(job.id) && canonicalJson(event.command.run) === canonicalJson(command.run))) {
                  const missing = missingRuntimeV2ChildResult(input, command, job);
                  return closeUnopenedJob(command, job, missing.summary, "failed");
                }
              }
              return closeUnopenedJob(command, job, "Dispatch interrupted. Check the current files before continuing.");
            });
          }
        }
        const versionedTask = command.payload.automaticTaskKey && command.payload.reviewVersions !== undefined;
        if ((automaticReview || versionedTask) && unopenedJobs.length) {
          await ensureFreshModelLaneMemorySnapshot(input.get().config);
          const reason = await reviewDispatchFailure(input, command, unopenedJobs);
          if (reason || signal.aborted) {
            input.logStoreEvent("runtime_v2_subagent_schedule_rejected", {
              turnId: command.run.turnId, runId: command.run.runId, commandKey: command.idempotencyKey,
              scheduleOrigin: command.payload.scheduleOrigin, reason: signal.aborted ? "parent_canceled" : reason,
            });
            closeCollaborationToolCall(input, command, "SUBAGENT_SCHEDULE_REJECTED: The committed review scope changed before dispatch. Continue with the current source.");
            return cancelUnopenedJobs(command, unopenedJobs, "只读审查启动条件已变化，父任务继续处理。");
          }
        }
        if (command.payload.optionalSourceVersions !== undefined && !checkedSourceScope &&
            unopenedJobs.length && !await sourceScopeCurrent(command)) {
          closeCollaborationToolCall(input, command, "SUBAGENT_SCHEDULE_REJECTED [code=subagent_optional_proposal_rejected] [reason=stale_source_evidence]: The scoped files changed before dispatch. Continue with the current source.");
          input.logStoreEvent("runtime_v2_subagent_schedule_rejected", {
            turnId: command.run.turnId, runId: command.run.runId, reason: "stale_source_evidence", reasonCode: "subagent_optional_proposal_rejected",
          });
          return cancelUnopenedJobs(command, unopenedJobs, "工作范围内的源码在启动前已变化。");
        }
        const events: RuntimeV2EventDraft[] = [];
        const scheduleOrigin = command.payload.scheduleOrigin ||
          (command.payload.automaticTaskKey || automaticReview ? "scheduler" : "provider");
        input.logStoreEvent("runtime_v2_subagent_batch_starting", {
          turnId: command.run.turnId, runId: command.run.runId,
          sessionKey: command.run.sessionKey, commandKey: command.idempotencyKey,
          scheduleOrigin,
          jobCount: jobs.length,
          modelRequestMode: String(command.payload.collaborationRequestMode || "serialized"),
          scopes: jobs.map((job) => job.scopeKey),
          tasks: jobs.map((job) => ({ id: job.id, taskKind: job.taskKind, allowedPathCount: job.allowedPaths.length })),
          concurrent: runSubagents.filter((job) => job.status === "queued" || job.status === "running").length > 1,
          resumed: jobs.some((job) => job.status === "running"),
        });
        for (const job of jobs) {
          if (!input.live.childRuns.has(job.id)) {
            input.live.childTelemetry.set(job.id, { firstTokenAt: job.firstTokenAt, closedAt: job.closedAt });
            if (job.taskKind === "implement" && job.accessMode === "write") {
              input.live.childWriteScopes.set(job.id, [...job.allowedPaths]);
            }
            input.live.childRuns.set(job.id, startRuntimeV2Child(input, job, signal));
          }
          if (job.status === "queued") {
            input.logStoreEvent("runtime_v2_subagent_request_opened", {
              turnId: command.run.turnId, runId: command.run.runId,
              jobId: job.id, scopeKey: job.scopeKey, allowedPaths: job.allowedPaths,
              scheduleOrigin,
              taskKind: job.taskKind || "explore", accessMode: job.accessMode || "read",
              implementationOperation: job.implementationOperation || null, startedInPhase: command.phase,
            });
            events.push({ type: "subagent.telemetry", run: command.run, telemetry: { jobId: job.id, phase: "request_opened", at: input.now() } });
          } else {
            input.logStoreEvent("runtime_v2_subagent_request_resumed", {
              scheduleOrigin,
              turnId: command.run.turnId, runId: command.run.runId, jobId: job.id, scopeKey: job.scopeKey,
            });
          }
        }
        closeCollaborationToolCall(input, command, startedSubagentReceipt(jobs));
        return events;
      }
      if (command.kind === "join_subagents") {
        const { deferredJobIds, parentTask } = command.payload;
        if (Array.isArray(deferredJobIds) && deferredJobIds.length && parentTask &&
          typeof parentTask === "object" && "id" in parentTask) {
          // Close only the provider call. No dependency promotion, child
          // cancellation, waiting on promises, or synthetic child result.
          closeCollaborationToolCall(input, command, deferredSubagentWaitReceipt(parentTask));
          input.logStoreEvent("runtime_v2_subagent_wait_deferred", {
            turnId: command.run.turnId, runId: command.run.runId, jobIds: deferredJobIds, taskId: parentTask.id,
          });
          return [];
        }
        if (command.payload.optionalJoinRejected === true) {
          const detail = "Specify the optional child handle and the parent action that needs its deliverable. Continue independent work until then.";
          closeCollaborationToolCall(input, command, `SUBAGENT_WAIT_REJECTED [code=subagent_optional_dependency_required]: ${detail}`);
          input.logStoreEvent("runtime_v2_subagent_reference_rejected", {
            turnId: command.run.turnId, runId: command.run.runId, reason: "optional_dependency_required",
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
        // A parent draft can race a preferred review that is already
        // streaming. Finish that review under its original deadline so its
        // handoff can invalidate the draft. Never promote a queued request.
        const finishReviews = command.payload.finalJoin === true && command.payload.finishActiveReviews === true &&
          command.payload.cancelUnusedProactive !== true && input.context.readOnlyStrategy === "analyze" &&
          input.context.turnInputContextSignals?.subagentPreference === "preferred" && !signal.aborted;
        const joiningReview = (job: RuntimeV2SubagentJob) => finishReviews && job.accessMode === "read" &&
          job.taskKind === "review" && job.proactiveKey && job.status === "running" &&
          input.live.childTelemetry.get(job.id)?.firstTokenAt != null;
        if (jobIds.length > 0) {
          // While the parent is joining a writer it cannot use the reserved
          // request slot. Release it even on automatic verification/final joins.
          for (const job of runSubagents) {
            if (!jobIds.includes(job.id) || !(joiningReview(job) || hasToolCallId && job.proactiveKey ||
                job.accessMode === "write" && !job.sourceToolCallId)) continue;
            const telemetry = input.live.childTelemetry.get(job.id);
            if (telemetry) telemetry.dependencyRequired = true;
            promoteModelLaneSubagentDependency(job.parentRunId, job.id);
          }
          if (automaticJoinReason) {
            input.logStoreEvent("runtime_v2_subagent_auto_join", {
              turnId: command.run.turnId, runId: command.run.runId, jobIds, reason: automaticJoinReason,
            });
          }
          input.logStoreEvent("runtime_v2_subagent_wait_requested", {
            turnId: command.run.turnId, runId: command.run.runId, jobIds,
            finalJoin: command.payload.finalJoin === true, automaticJoinReason: automaticJoinReason || null,
          });
        }
        if (command.payload.cancelUnusedProactive === true ||
          (command.payload.finalJoin === true && !command.payload.automaticJoinReason && !command.payload.toolCallId)) {
          for (const job of runSubagents) {
            if (job.proactiveKey && jobIds.includes(job.id) && !joiningReview(job) && input.live.childTelemetry.get(job.id)?.closedAt == null) {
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
            return Promise.all(jobIds.map(async (jobId) => {
              const promise = input.live.childRuns.get(jobId);
              if (promise) return await promise;
              const job = runSubagents.find((candidate) => candidate.id === jobId);
              return job ? missingRuntimeV2ChildResult(input, command, job) : null;
            }));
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
            racePromises.push(promise.then((value) => {
              settledByJobId.set(jobId, value);
              return jobId;
            }));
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
          if (!result) { results.push(null); continue; }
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
            type: "subagent.completed", run: command.run, jobId: result.job.id, status: result.status,
            ...interruption,
            summary: result.summary,
            ...(result.inheritedEvidence.length > 0 ? { inheritedEvidence: result.inheritedEvidence } : {}),
            evidence: result.evidence,
            ...(result.report ? { report: result.report } : {}),
          });
          observedJobs.push({
            ...result.job, status: result.status,
            firstTokenAt: telemetry?.firstTokenAt || null, closedAt: telemetry?.closedAt || input.now(),
            summary: result.summary, report: result.report,
          });
          const handoff = recordRuntimeV2JoinedChildAnchor(
            input.live, result, input.context?.readOnlyStrategy === "analyze",
            runtimeV2SubagentCitationPrefix(scheduledSubagents || [], result.job),
            aggregate,
          );
          childSections.push(handoff.toolContent);
          if (handoff.delivered) {
            events.push({
              type: "subagent.handoff_delivered", run: command.run, jobId: result.job.id,
              contextEntryId: handoff.contextEntryId, evidenceIds: handoff.evidenceIds,
              ...(handoff.citationPrefix ? { citationPrefix: handoff.citationPrefix } : {}),
            });
          }
          input.logStoreEvent("runtime_v2_subagent_joined", {
            turnId: command.run.turnId, runId: command.run.runId, jobId: result.job.id, status: result.status,
            ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
            ...interruption,
            firstTokenAt: telemetry?.firstTokenAt || null, closedAt: telemetry?.closedAt || null,
            evidenceTargets: result.evidence.map((evidence) => evidence.target), structuredReport: !!result.report,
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
          turnId: command.run.turnId, runId: command.run.runId, jobCount: observedJobs.length,
          waitMode: waitAny ? "any" : "all", remainingActiveCount: remainingActiveJobs.length,
          peakInFlight: concurrency.peakInFlight, hasRequestOverlap: concurrency.hasRequestOverlap, ...overlapDiagnostics,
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
      throw new Error(`Unsupported Runtime scheduler command: ${command.kind}`);
    },
  };
}
