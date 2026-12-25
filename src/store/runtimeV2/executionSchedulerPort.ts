import {
  areRuntimeV2SubagentWriteScopesDisjoint,
  authorizeRuntimeV2WriteDelegation,
  comparableMutationVersion,
  deriveRuntimeV2SubagentConcurrency,
  RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN,
  runtimeV2SubagentScopeFits,
  runtimeV2DirectContractReviews,
  runtimeV2SubagentCitationPrefix,
  runtimeV2SubagentModelHandle,
  runtimeV2SubagentStartHasRunway,
  runtimeV2JobMatchesSchedule,
  runtimeV2OfferedReadSources,
  scheduleRuntimeV2Subagents,
  type RuntimeV2EventDraft,
  type RuntimeV2Command,
  type RuntimeV2DirectContractReviewProof,
  type RuntimeV2SubagentJob,
  type SchedulerPort,
} from "../../lib/runtime-v2";
import type { RuntimeV2ExecutionPortsInput } from "./executionContext";
import { attachFailureReasonCode, describeWorkspaceToolFailure, readFailureReasonCode } from "../../lib/workspaceToolFailure";
import {
  aggregateForCurrentTurn,
  approvedPlanForCurrentTurn,
} from "./executionAggregate";
import { assertRuntimeV2SubagentScheduleRunway, closeCollaborationToolCall } from "./executionSchedulerAdmission";
import { runtimeV2ModelSelectedSubagentCandidate, runtimeV2SubagentCapacityFromCommand } from "./executionSubagentCandidate";
import { startRuntimeV2Child } from "./executionSubagentRunner";
import {
  closeAlreadySettledSubagentWaitCall,
  closeNoActiveSubagentWaitCall,
  commitCompletedRuntimeV2ChildTransaction,
  formatRuntimeV2SubagentJoinResults,
  recordRuntimeV2JoinedChildAnchor,
  writeRuntimeV2SettledBatchAnchor,
} from "./executionSubagentJoin";
import { runtimeV2ParentOverlapDiagnostics } from "./executionSubagentOverlap";
import { directExecuteScopeForSubagent } from "./executionSubagentStaging";
import type { RuntimeV2ChildResult } from "./executionTypes";
import { ensureFreshModelLaneMemorySnapshot, promoteModelLaneSubagentDependency } from "../../lib/modelLaneCoordinator";
import { canonicalJson } from "../../lib/canonicalJson";
import { resolveSubagentCapacityPolicy } from "../../lib/subagents";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import { defaultReadWorkspaceFileVersion } from "./sessionSourceCarryover";

function fallbackScheduleScopeKey(command: Parameters<NonNullable<SchedulerPort["prepareSchedule"]>>[0]["command"]): string {
  const args = command.payload.arguments && typeof command.payload.arguments === "object" && !Array.isArray(command.payload.arguments)
    ? command.payload.arguments as Record<string, unknown>
    : {};
  return (typeof args.task_key === "string" && args.task_key.trim().slice(0, 256)) ||
    (typeof command.payload.toolCallId === "string" && command.payload.toolCallId.trim().slice(0, 256)) ||
    command.idempotencyKey.slice(0, 256);
}

function optionalDelegationFeedback(reason: string, rejectedPlanOffer: boolean): string {
  switch (reason) {
    case "proposal_scope_mismatch":
      if (rejectedPlanOffer) return "The requested paths, task kind or evidence did not match an offered planning scope. Continue the parent task directly and use authorized reads for any missing facts.";
      return "No child started. Match one current suggestion's task_kind, required_paths and evidence_refs exactly. Omit allowed_paths or include all required_paths within that suggestion. You can continue directly.";
    case "previous_read_failed":
      return "An earlier child could not complete this read assignment. Check its available evidence and take over any remaining checks in the parent. Changing citations or auxiliary files cannot restart it.";
    case "invalid_source_scope":
      return "Use workspace-relative paths. Omit allowed_paths or include all required_paths in it.";
    case "no_independent_scope":
      return "No current suggestion matches these evidence references. Handle this work directly or propose a separate fresh investigation without evidence_refs.";
    case "already_delegated":
      return "This work is already assigned. Use its findings when available.";
    case "source_evidence_mismatch":
    case "stale_source_evidence":
      return "The assignment needs current primary evidence for the selected files.";
    case "missing_implementation_operation":
      return "No child started. Your write proposal omitted implementation_operation. If you still want to delegate, resend the proposal with implementation_operation set to the exact create, modify or delete operation from the current contract or ready approved step.";
    case "invalid_implementation_scope":
      return "Assign one pending contract or ready approved plan file with its exact operation and implementation_plan. Otherwise continue directly.";
    default:
      return describeWorkspaceToolFailure(reason, "en")?.modelHint ??
        "An independent read needs an objective, narrow workspace-relative required_paths and spare capacity. Continue any independent work.";
  }
}

export function createRuntimeV2SchedulerPort(input: RuntimeV2ExecutionPortsInput): SchedulerPort {
  const checkedSourceScopes = new Set<string>();
  const automaticReviewAdmission = (command: RuntimeV2Command) => {
    const state = aggregateForCurrentTurn(input);
    if (!state || input.context.turnInputContextSignals?.subagentPreference !== "preferred" ||
      canonicalJson(state.run?.identity ?? null) !== canonicalJson(command.run) ||
      state.turn.workspaceKey !== input.context.runWorkspace ||
      !runtimeV2SubagentStartHasRunway({ now: input.now(), lifecycleDeadlineAt: input.lifecycleDeadlineAt })) return;

    const review = runtimeV2DirectContractReviews(state).find(({ proof, candidate }) =>
      candidate.proactiveKey === command.payload.proactiveKey && canonicalJson(proof) === canonicalJson(command.payload.directContractReview));
    if (!review) return;
    const policy = resolveSubagentCapacityPolicy(input.get().config);
    const capacity = Math.min(policy.maxActiveRequests, runtimeV2SubagentCapacityFromCommand(command));
    const active = state.subagents.filter(job => job.parentRunId === command.run.runId &&
      (job.status === "queued" || job.status === "running") && !runtimeV2JobMatchesSchedule(job, command));
    if (policy.modelRequestMode !== "parallel" || active.length >= capacity || active.some(job =>
      !areRuntimeV2SubagentWriteScopesDisjoint(job.allowedPaths, [review.proof.target, review.proof.parentTarget]))) return;
    return { ...review, capacity, workspace: state.turn.workspaceKey };
  };

  const cancelUnopenedJobs = (command: RuntimeV2Command, jobs: readonly RuntimeV2SubagentJob[], summary: string): RuntimeV2EventDraft[] =>
    jobs.flatMap(job => [
      ...(job.status === "running" && job.closedAt === null
        ? [{ type: "subagent.telemetry" as const, run: command.run, telemetry: { jobId: job.id, phase: "closed" as const, at: input.now() } }]
        : []),
      { type: "subagent.completed" as const, run: command.run, jobId: job.id, status: "canceled" as const, summary, evidence: [] },
    ]);

  const verifyAutomaticReviewResult = async (result: RuntimeV2ChildResult): Promise<RuntimeV2ChildResult> => {
    if (result.job.scheduleOrigin !== RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN || result.status !== "completed") return result;
    const state = aggregateForCurrentTurn(input);
    const schedule = state?.events.find(event => event.type === "command.scheduled" &&
      event.command.kind === "schedule_subagents" && runtimeV2JobMatchesSchedule(result.job, event.command));
    const proof = schedule?.type === "command.scheduled" ? schedule.command.payload.directContractReview as RuntimeV2DirectContractReviewProof : undefined;
    const workspace = state?.turn.workspaceKey;
    const reads = new Set(result.evidence.filter(evidence => evidence.kind === "source" &&
      normalizeValidationWorkspaceCwd(evidence.target, workspace) === proof?.target &&
      comparableMutationVersion(evidence.version) === proof?.version).map(evidence => evidence.id));
    const report = result.report;
    const findings = report?.findings.flatMap(finding => {
      const evidenceIds = finding.evidenceIds.filter(id => reads.has(id));
      return evidenceIds.length ? [{ ...finding, evidenceIds }] : [];
    });
    if (proof && workspace && report && findings?.length &&
      await defaultReadWorkspaceFileVersion(proof.target, workspace) === proof.version) {
      return { ...result, report: { ...report, findings } };
    }
    input.logStoreEvent("runtime_v2_subagent_review_discarded", {
      turnId: result.job.run.turnId, runId: result.job.parentRunId, jobId: result.job.id,
      scheduleOrigin: result.job.scheduleOrigin, reason: reads.size ? "source_version_unconfirmed" : "current_child_citation_missing",
    });
    return { ...result, status: "canceled", summary: "只读审查缺少当前版本的源码证据，父任务继续处理。", report: null, inheritedEvidence: [], evidence: [] };
  };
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
      const automaticReview = command.payload.scheduleOrigin === RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN;
      if (!automaticReview && command.payload.proactiveKey && !command.payload.toolCallId) return null;
      if (typeof command.payload.optionalDelegationRejected === "string") rejectOptional(command, command.payload.optionalDelegationRejected);
      assertRuntimeV2SubagentScheduleRunway(input, command);
      const automatic = automaticReview
        ? (await ensureFreshModelLaneMemorySnapshot(input.get().config), automaticReviewAdmission(command))
        : undefined;
      if (automaticReview && !automatic) rejectOptional(command, "automatic_review_unavailable");
      const existingJobs = (aggregateForCurrentTurn(input)?.subagents || []).filter((job) =>
        job.parentRunId === command.run.runId
      );
      const requestCapacity = automatic?.capacity ?? runtimeV2SubagentCapacityFromCommand(command);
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
        // Older checkpoints may carry a runtime-authored review without a tool call.
        const candidate = automatic && !command.payload.toolCallId ? automatic.candidate : {
          ...runtimeV2ModelSelectedSubagentCandidate(command),
          ...(automatic ? { scheduleOrigin: automatic.candidate.scheduleOrigin } : {}),
        };
        if (automatic && (candidate.taskKind !== "review" || candidate.scopeKey !== automatic.candidate.scopeKey ||
            candidate.allowedPaths.length !== 1 || candidate.allowedPaths[0] !== automatic.proof.target)) {
          throw new Error("The selected review must match the committed file and its version.");
        }
        candidateScopeKey = candidate.scopeKey;
        const aggregate = aggregateForCurrentTurn(input);
        const writeAuth = authorizeRuntimeV2WriteDelegation({
          aggregate,
          optionalImplementation: command.payload.optionalImplementation === true,
          approved: typeof approvedPlanForCurrentTurn === "function" ? approvedPlanForCurrentTurn(input) : null,
          workspace: input.context?.runWorkspace || aggregate?.turn.workspaceKey || "",
          taskKind: candidate.taskKind,
          accessMode: candidate.accessMode,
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
      if (hasSourceScope) checkedSourceScopes.add(command.idempotencyKey);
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
        const automaticReview = command.payload.scheduleOrigin === RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN;
        const jobs = runSubagents.filter((job) =>
          (job.status === "queued" || job.status === "running") && runtimeV2JobMatchesSchedule(job, command)
        );
        if (!automaticReview && command.payload.proactiveKey && !command.payload.toolCallId) {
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
          throw new Error("Runtime v2 scheduler could not resolve the child job committed for this spawn_subagent call.");
        }
        const checkedSourceScope = checkedSourceScopes.delete(command.idempotencyKey);
        const unopenedJobs = jobs.filter(job => !input.live.childRuns.has(job.id));
        if (automaticReview && unopenedJobs.length) {
          await ensureFreshModelLaneMemorySnapshot(input.get().config);
          const automatic = automaticReviewAdmission(command);
          const reason = !automatic ? "automatic_review_unavailable" :
            await defaultReadWorkspaceFileVersion(automatic.proof.target, automatic.workspace) !== automatic.proof.version ? "stale_source_evidence" : null;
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
        input.logStoreEvent("runtime_v2_subagent_batch_starting", {
          turnId: command.run.turnId, runId: command.run.runId,
          sessionKey: command.run.sessionKey, commandKey: command.idempotencyKey,
          scheduleOrigin: command.payload.scheduleOrigin || "provider",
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
              scheduleOrigin: job.scheduleOrigin || "provider",
              taskKind: job.taskKind || "explore", accessMode: job.accessMode || "read",
              implementationOperation: job.implementationOperation || null, startedInPhase: command.phase,
            });
            events.push({ type: "subagent.telemetry", run: command.run, telemetry: { jobId: job.id, phase: "request_opened", at: input.now() } });
          } else {
            input.logStoreEvent("runtime_v2_subagent_request_resumed", {
              turnId: command.run.turnId, runId: command.run.runId, jobId: job.id, scopeKey: job.scopeKey,
            });
          }
        }
        closeCollaborationToolCall(input, command, [
          "SUBAGENT_STARTED",
          ...jobs.map(job => JSON.stringify({
            subagent_ids: runtimeV2SubagentModelHandle(job),
            access: job.accessMode === "write"
              ? "staged edit, pending review at join" : "read-only report, parent handles file changes",
          })),
        ].join("\n"));
        return events;
      }
      if (command.kind === "join_subagents") {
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
            closeAlreadySettledSubagentWaitCall(input, command, settledJobs);
            input.logStoreEvent("runtime_v2_subagent_wait_already_settled", {
              turnId: command.run.turnId, runId: command.run.runId, requestedJobIds, alreadySettledJobIds,
            });
            return [];
          }
          const activeTaskHandles = runSubagents
            .filter((job) => job.status === "queued" || job.status === "running")
            .map(runtimeV2SubagentModelHandle);
          const detail = `wait_subagents did not match an active child task handle: ${requestedJobIds.join(", ")}. Active handles: ${activeTaskHandles.join(", ") || "none"}.`;
          input.logStoreEvent("runtime_v2_subagent_reference_rejected", {
            turnId: command.run.turnId, runId: command.run.runId, requestedJobIds, activeTaskHandles,
          });
          closeCollaborationToolCall(input, command, `SUBAGENT_WAIT_REJECTED [code=subagent_wait_handle_not_found]: ${detail} Continue independent parent work.`);
          throw attachFailureReasonCode(new Error(detail), "subagent_wait_handle_not_found");
        }
        const hasToolCallId = typeof command.payload.toolCallId === "string" && command.payload.toolCallId.trim().length > 0;
        if (hasToolCallId && jobIds.length === 0 && requestedJobIds.length === 0) {
          closeNoActiveSubagentWaitCall(input, command);
          return [];
        }
        if (jobIds.length > 0) {
          if (hasToolCallId) {
            for (const job of runSubagents) {
              if (!job.proactiveKey || !jobIds.includes(job.id)) continue;
              const telemetry = input.live.childTelemetry.get(job.id);
              if (telemetry) telemetry.dependencyRequired = true;
              promoteModelLaneSubagentDependency(job.parentRunId, job.id);
            }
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
            if (job.proactiveKey && jobIds.includes(job.id) && input.live.childTelemetry.get(job.id)?.closedAt == null) {
              input.live.childAbortControllers.get(job.id)?.abort("optional_collaboration_no_longer_needed");
            }
          }
        }
        const rawResults = await Promise.all(jobIds.map(async (jobId) => {
          const promise = input.live.childRuns.get(jobId);
          if (promise) return await promise;
          const job = runSubagents.find((candidate) => candidate.id === jobId);
          return job ? {
            job, status: "failed" as const,
            summary: "子智能体请求在进程重启后无法继续；已结束该子任务并保留父任务证据。",
            report: null, inheritedEvidence: [], evidence: [],
          } : null;
        }));
        const results: Array<RuntimeV2ChildResult | null> = [];
        for (const result of rawResults) {
          if (!result) { results.push(null); continue; }
          try {
            const verified = await verifyAutomaticReviewResult(result);
            results.push(await commitCompletedRuntimeV2ChildTransaction({ ports: input, command, result: verified, signal }));
          } finally {
            input.live.childWriteScopes.delete(result.job.id);
          }
        }
        const events: RuntimeV2EventDraft[] = [];
        const observedJobs: RuntimeV2SubagentJob[] = [];
        const childSections: string[] = [];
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
        const aggregate = aggregateForCurrentTurn(input);
        const observedById = new Map(observedJobs.map((job) => [job.id, job]));
        const allObservedJobs = (aggregate?.subagents || [])
          .filter((job) => job.parentRunId === command.run.runId)
          .map((job) => observedById.get(job.id) || job);
        for (const job of observedJobs) {
          if (!allObservedJobs.some((candidate) => candidate.id === job.id)) allObservedJobs.push(job);
        }
        const concurrency = deriveRuntimeV2SubagentConcurrency(allObservedJobs);
        const overlapDiagnostics = runtimeV2ParentOverlapDiagnostics({ jobs: allObservedJobs, aggregate, measuredAt: input.now() });
        input.logStoreEvent("runtime_v2_subagent_batch_joined", {
          turnId: command.run.turnId, runId: command.run.runId, jobCount: observedJobs.length,
          peakInFlight: concurrency.peakInFlight, hasRequestOverlap: concurrency.hasRequestOverlap, ...overlapDiagnostics,
        });
        const remainingActiveJobs = allObservedJobs.filter((job) => job.status === "queued" || job.status === "running");
        if (!hasToolCallId && observedJobs.length > 0 && remainingActiveJobs.length === 0) {
          writeRuntimeV2SettledBatchAnchor(input.live, allObservedJobs, observedJobs.length);
        }
        closeCollaborationToolCall(input, command, formatRuntimeV2SubagentJoinResults(childSections, observedJobs));
        return events;
      }
      throw new Error(`Unsupported Runtime v2 scheduler command: ${command.kind}`);
    },
  };
}
