import { canonicalJson } from "../../lib/canonicalJson";
import {
  areRuntimeV2SubagentWriteScopesDisjoint as disjoint,
  comparableMutationVersion,
  RUNTIME_V2_ADVISORY_REVIEW_SCOPE_PREFIX,
  RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN,
  runtimeV2DirectContractReviews,
  runtimeV2JobMatchesSchedule,
  runtimeV2SubagentStartHasRunway,
  type RuntimeV2Command,
  type RuntimeV2DirectContractReviewProof,
  type RuntimeV2SubagentJob,
  type RuntimeV2SubagentScopeCandidate,
} from "../../lib/runtime-v2";
import { automaticReviewPhase } from "../../lib/runtime-v2/automaticReview";
import { runtimeV2PendingGuidance } from "../../lib/runtime-v2/guidance";
import { taskSourceIndex } from "../../lib/runtime-v2/turnTaskTargets";
import { resolveSubagentCapacityPolicy } from "../../lib/subagents";
import { normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import { aggregateForCurrentTurn } from "./executionAggregate";
import type { RuntimeV2ExecutionPortsInput } from "./executionContext";
import { runtimeV2SubagentCapacityFromCommand } from "./executionSubagentCandidate";
import type { RuntimeV2ChildResult } from "./executionTypes";
import { deriveProactiveCollaboration } from "./proactiveSubagents";
import { defaultReadWorkspaceFileVersion } from "./sessionSourceCarryover";

type Version = { readonly path: string; readonly version: string };
interface Review {
  readonly capacity: number;
  readonly workspace: string;
  readonly candidate: RuntimeV2SubagentScopeCandidate;
  readonly versions: readonly Version[];
  readonly proof?: RuntimeV2DirectContractReviewProof;
}

export function isAutomaticReview(command: RuntimeV2Command): boolean {
  return command.payload.scheduleOrigin === RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN ||
    command.payload.automaticReviewKey !== undefined;
}

/** Reconstruct permissions and the exact evidence scope at the scheduler
 * boundary. A persisted key is a reference, never authority to read a path. */
export function automaticReviewAdmission(input: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command): Review | undefined {
  const state = aggregateForCurrentTurn(input);
  if (!state || state.run?.status !== "running" || state.subagentRequirement === "required" ||
      state.recovery.exhausted || runtimeV2PendingGuidance(state) ||
      input.context.turnInputContextSignals?.subagentPreference !== "preferred" ||
      canonicalJson(state.run.identity) !== canonicalJson(command.run) ||
      state.turn.workspaceKey !== input.context.runWorkspace || command.payload.automaticTaskKey !== undefined ||
      !runtimeV2SubagentStartHasRunway({ now: input.now(), lifecycleDeadlineAt: input.lifecycleDeadlineAt })) return;
  const policy = resolveSubagentCapacityPolicy(input.get().config);
  const capacity = Math.min(policy.maxConcurrentChildren ?? policy.maxActiveRequests, runtimeV2SubagentCapacityFromCommand(command));
  const workspace = state.turn.workspaceKey;
  const active = state.subagents.filter(job => job.parentRunId === command.run.runId &&
    (job.status === "queued" || job.status === "running") && !runtimeV2JobMatchesSchedule(job, command));
  if (policy.modelRequestMode !== "parallel" || active.length >= capacity) return;

  if (command.payload.scheduleOrigin === RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN) {
    const review = runtimeV2DirectContractReviews(state).find(({ proof, candidate }) =>
      candidate.proactiveKey === command.payload.proactiveKey && canonicalJson(proof) === canonicalJson(command.payload.directContractReview));
    if (!review || command.payload.automaticReviewKey !== undefined || active.some(job =>
        !disjoint(job.allowedPaths, [review.proof.target, review.proof.parentTarget]))) return;
    return { ...review, capacity, workspace, versions: [{ path: review.proof.target, version: review.proof.version }] };
  }

  if (command.payload.toolCallId || command.payload.optionalImplementation || !automaticReviewPhase(state)) return;
  const evidence = deriveProactiveCollaboration({
    ...input.planningReview, state, capacity, workspace, preference: "preferred", requestMode: policy.modelRequestMode,
    baseline: input.context.projectBaselineContext, language: input.context.phaseLanguage,
    now: input.now(), lifecycleDeadlineAt: input.lifecycleDeadlineAt, checkingSchedule: command,
  });
  if (!evidence || !("candidate" in evidence)) return;
  const candidate = [evidence.candidate, ...evidence.alternatives ?? []].find(item =>
    item.scopeKey === command.payload.automaticReviewKey && item.proactiveKey === command.payload.proactiveKey);
  if (!candidate?.reviewVersions?.length || candidate.accessMode !== "read" ||
      candidate.taskKind === "implement" || candidate.directContractReview ||
      canonicalJson(candidate.reviewVersions) !== canonicalJson(command.payload.reviewVersions ?? null) ||
      (command.payload.parentPaths !== undefined && canonicalJson(candidate.parentPaths) !== canonicalJson(command.payload.parentPaths)) ||
      active.some(job => !disjoint(job.allowedPaths, [...candidate.allowedPaths, ...candidate.parentPaths]))) return;
  return { capacity, workspace, candidate, versions: candidate.reviewVersions };
}

async function versionsCurrent(workspace: string, versions: readonly Version[]) {
  for (const { path, version } of versions) {
    if (await defaultReadWorkspaceFileVersion(path, workspace) !== version) return false;
  }
  return true;
}

/** Evidence-backed tasks inherit only the child's exact current sources.
 * Never probe a path supplied by persisted metadata outside that scope. */
async function taskSourcesCurrent(
  input: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command, job: RuntimeV2SubagentJob,
) {
  const state = aggregateForCurrentTurn(input);
  if (!state || state.turn.workspaceKey !== input.context.runWorkspace ||
      canonicalJson(state.run?.identity ?? null) !== canonicalJson(command.run) ||
      !runtimeV2JobMatchesSchedule(job, command) || job.accessMode !== "read" || !job.allowedPaths.length) return false;
  const { currentReads, currentRunReads } = taskSourceIndex(state);
  if (job.allowedPaths.some(path => !currentRunReads.has(path))) return false;
  const versions = job.allowedPaths.map(path => ({ path, version: currentReads.get(path)! }));
  return canonicalJson(versions) === canonicalJson(command.payload.reviewVersions) &&
    versionsCurrent(state.turn.workspaceKey, versions);
}

export async function reviewDispatchFailure(
  input: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command, jobs: readonly RuntimeV2SubagentJob[],
) {
  if (command.payload.automaticTaskKey) {
    return jobs.length === 1 && await taskSourcesCurrent(input, command, jobs[0]!) ? null : "stale_source_evidence";
  }
  const review = automaticReviewAdmission(input, command);
  if (!review || jobs.length !== 1 || jobs.some(job => job.accessMode !== "read" ||
      job.scopeKey !== review.candidate.scopeKey || job.taskKind !== review.candidate.taskKind ||
      canonicalJson(job.allowedPaths) !== canonicalJson(review.candidate.allowedPaths))) return "automatic_review_unavailable";
  return await versionsCurrent(review.workspace, review.versions) ? null : "stale_source_evidence";
}

export async function verifyAutomaticReviewResult(input: RuntimeV2ExecutionPortsInput, result: RuntimeV2ChildResult): Promise<RuntimeV2ChildResult> {
  if (result.status !== "completed" || !result.job.proactiveKey) return result;
  const state = aggregateForCurrentTurn(input);
  const schedule = state?.events.find(event => event.type === "command.scheduled" &&
    event.command.kind === "schedule_subagents" && runtimeV2JobMatchesSchedule(result.job, event.command));
  const payload = schedule?.type === "command.scheduled" ? schedule.command.payload : undefined;
  const workspace = state?.turn.workspaceKey;
  if (result.job.scheduleOrigin !== RUNTIME_V2_DIRECT_CONTRACT_REVIEW_ORIGIN) {
    // The parent may legitimately have changed its own files. Only the
    // child's versioned findings must remain current for the handoff.
    if (payload?.automaticTaskKey && payload.reviewVersions !== undefined && schedule?.type === "command.scheduled") {
      if (await taskSourcesCurrent(input, schedule.command, result.job)) return result;
    } else if (payload?.automaticReviewKey) {
      const versions = Array.isArray(payload.reviewVersions)
        ? payload.reviewVersions.filter(item => result.job.allowedPaths.includes(item?.path)) : [];
      if (result.job.scopeKey.startsWith(RUNTIME_V2_ADVISORY_REVIEW_SCOPE_PREFIX)) {
        const targetVersion = versions.length === 1 ? versions[0] : undefined;
        const reads = new Set(result.evidence.filter(evidence => evidence.kind === "source" &&
          normalizeValidationWorkspaceCwd(evidence.target, workspace) === targetVersion?.path &&
          comparableMutationVersion(evidence.version) === targetVersion?.version).map(evidence => evidence.id));
        const report = result.report;
        const findings = report?.findings.flatMap(finding => {
          const evidenceIds = finding.evidenceIds.filter(id => reads.has(id));
          return evidenceIds.length ? [{ ...finding, evidenceIds }] : [];
        });
        if (targetVersion && workspace && report && findings?.length &&
            await defaultReadWorkspaceFileVersion(targetVersion.path, workspace) === targetVersion.version) {
          return { ...result, report: { ...report, findings } };
        }
        input.logStoreEvent("runtime_v2_subagent_review_discarded", {
          turnId: result.job.run.turnId, runId: result.job.parentRunId, jobId: result.job.id,
          reason: reads.size ? "source_version_unconfirmed" : "current_child_citation_missing",
        });
        return { ...result, status: "canceled", summary: "只读审查缺少当前版本的源码证据，父任务继续处理。", report: null, inheritedEvidence: [], evidence: [] };
      }
      if (workspace && versions.length && await versionsCurrent(workspace, versions)) return result;
    } else return result;
    input.logStoreEvent("runtime_v2_subagent_review_discarded", {
      turnId: result.job.run.turnId, runId: result.job.parentRunId, jobId: result.job.id, reason: "source_version_unconfirmed",
    });
    return { ...result, status: "canceled", summary: "审查文件已变化，父任务继续处理。", report: null, inheritedEvidence: [], evidence: [] };
  }
  const proof = payload?.directContractReview as RuntimeV2DirectContractReviewProof | undefined;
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
}
