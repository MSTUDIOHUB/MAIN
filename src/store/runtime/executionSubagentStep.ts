import type { AgentMessage } from "../../lib/agentMessages";
import type { SubagentLiveProgressHandle } from "../../lib/subagentLiveProgress";
import type { bindSubagentControl } from "../../lib/subagentControl";
import {
  buildRuntimeV2SubagentReportRepairPrompt,
  runtimeV2ChildEvidenceId,
  runtimeV2EvidenceVersion,
  type RuntimeV2EvidenceReference,
  type RuntimeV2NormalizedToolCall,
  type RuntimeV2SubagentJob,
} from "../../lib/runtime";
import { runtimeV2ParentEvidenceLabel } from "../../lib/runtime/subagentReport";
import type { RuntimeV2ChildResult, RuntimeV2ExecutionPortsInput, RuntimeV2StagedChildMutation } from "./executionTypes";
import { providerAssistantHistory } from "./providerChatHistory";
import { stageRuntimeV2ChildMutation } from "./executionSubagentMutation";
import { allAllowedTargetsStaged, upsertStagedChildMutation } from "./executionSubagentStaging";
import { normalizedRuntimeV2SubagentPath, runtimeV2SubagentPathsOverlap } from "./executionSubagentWriteScope";
import { completedChildResult } from "./executionSubagentResult";
import type { RuntimeV2ChildRecoveryContext, RuntimeV2ChildStepResult } from "./executionSubagentProvider";
import type { RuntimeV2MaterializedSourceCoverage } from "./executionTypes";

export function buildRuntimeV2ChildRecoveryContext(params: {
  readonly job: RuntimeV2SubagentJob;
  readonly sourceCoverage?: readonly RuntimeV2MaterializedSourceCoverage[];
  readonly observedVersions: ReadonlyMap<string, string>;
  readonly inheritedEvidence: readonly RuntimeV2EvidenceReference[];
  readonly stagedMutations: readonly RuntimeV2StagedChildMutation[];
}): RuntimeV2ChildRecoveryContext {
  const { job, sourceCoverage, observedVersions, inheritedEvidence, stagedMutations } = params;
  const observedTargetByNorm = new Map<string, string>();
  for (const allowed of job.allowedPaths) {
    observedTargetByNorm.set(normalizedRuntimeV2SubagentPath(allowed), allowed);
  }
  for (const item of sourceCoverage ?? []) {
    observedTargetByNorm.set(normalizedRuntimeV2SubagentPath(item.target), item.target);
  }
  const availableSourceTargets = [...new Set([
    ...(sourceCoverage ?? []).map((item) => item.target),
    ...[...observedVersions.keys()].map((norm) => observedTargetByNorm.get(norm) ?? norm),
  ])];
  const stagedTargets = [...new Set(stagedMutations.flatMap((item) => item.targets))];
  const remainingAllowedTargets = job.allowedPaths.filter((allowed) =>
    !stagedMutations.some((staged) =>
      staged.targets.some((target) => runtimeV2SubagentPathsOverlap(allowed, target)),
    ),
  );
  const unreadAllowedTargets =
    job.taskKind === "implement" && job.implementationOperation !== "create"
      ? remainingAllowedTargets.filter((allowed) =>
          !observedVersions.has(normalizedRuntimeV2SubagentPath(allowed)),
        )
      : [];
  return {
    availableSourceTargets,
    inheritedEvidenceIds: inheritedEvidence.slice(0, 12).map((item) => runtimeV2ParentEvidenceLabel(item.id)),
    stagedTargets,
    remainingAllowedTargets,
    unreadAllowedTargets,
    canStageMutations:
      job.taskKind === "implement" &&
      job.accessMode === "write" &&
      remainingAllowedTargets.length > 0 &&
      (job.implementationOperation === "create" ||
        unreadAllowedTargets.length < remainingAllowedTargets.length),
  };
}

export function settleRuntimeV2ChildFinalResponse(params: {
  readonly job: RuntimeV2SubagentJob;
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
  readonly control: ReturnType<typeof bindSubagentControl>;
  readonly telemetry: { firstTokenAt: number | null; closedAt: number | null } | undefined;
  readonly result: RuntimeV2ChildStepResult;
  readonly messages: AgentMessage[];
  readonly inheritedEvidence: readonly RuntimeV2EvidenceReference[];
  readonly evidence: readonly RuntimeV2EvidenceReference[];
  readonly sourceEvidenceIds: ReadonlySet<string>;
  readonly stagedMutations: readonly RuntimeV2StagedChildMutation[];
  readonly reportRepairUsed: boolean;
  readonly appendGuidance: (notes: string[]) => void;
}):
  | { readonly action: "return"; readonly completed: RuntimeV2ChildResult }
  | { readonly action: "continue"; readonly reportRepairUsed: boolean }
  | { readonly action: "break" } {
  const summary = params.result.visibleText || "";
  const pending = params.control.takeGuidance();
  if (pending) {
    if (summary.trim()) {
      params.messages.push(providerAssistantHistory(params.result) ?? { role: "assistant", content: summary });
    }
    params.appendGuidance(pending);
    return { action: "continue", reportRepairUsed: params.reportRepairUsed };
  }
  try {
    const completed = completedChildResult({
      job: params.job,
      summary,
      inheritedEvidence: params.inheritedEvidence,
      evidence: params.evidence,
      sourceEvidenceIds: params.sourceEvidenceIds,
      stagedMutations: params.stagedMutations,
    });
    if (params.telemetry) params.telemetry.closedAt = params.ports.now();
    return { action: "return", completed };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (
      reason.startsWith("RUNTIME_V2_SUBAGENT_REPORT_INVALID") &&
      params.evidence.length + params.inheritedEvidence.length > 0 &&
      !params.reportRepairUsed &&
      !params.signal.aborted &&
      Date.now() < params.deadlineAt
    ) {
      params.ports.logStoreEvent("runtime_v2_subagent_report_repair_requested", {
        turnId: params.job.run.turnId,
        runId: params.job.run.runId,
        jobId: params.job.id,
        evidenceCount: params.evidence.length,
        reason,
      });
      if (summary.trim()) {
        params.messages.push(providerAssistantHistory(params.result) ?? { role: "assistant", content: summary });
      }
      params.messages.push({
        role: "user",
        content: buildRuntimeV2SubagentReportRepairPrompt({
          evidence: params.evidence,
          inheritedEvidence: params.inheritedEvidence,
          sourceEvidenceIds: params.sourceEvidenceIds,
          hasPreviousSummary: Boolean(summary.trim()),
          previousSummary: summary,
          rejectionReason: reason,
        }),
      });
      return { action: "continue", reportRepairUsed: true };
    }
    params.ports.logStoreEvent("runtime_v2_subagent_report_rejected", {
      turnId: params.job.run.turnId,
      runId: params.job.run.runId,
      jobId: params.job.id,
      evidenceCount: params.evidence.length,
      reason,
    });
    return { action: "break" };
  }
}

export async function executeRuntimeV2ChildStagedMutation(params: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly job: RuntimeV2SubagentJob;
  readonly progress: SubagentLiveProgressHandle;
  readonly call: RuntimeV2NormalizedToolCall;
  readonly observedVersions: ReadonlyMap<string, string>;
  readonly stagedMutations: RuntimeV2StagedChildMutation[];
  readonly evidence: RuntimeV2EvidenceReference[];
  readonly fingerprints: Set<string>;
  readonly evidenceOrdinal: number;
  readonly appendToolResult: (callId: string, content: string) => void;
}): Promise<{ readonly progressed: boolean }> {
  const { ports, job, progress, call, observedVersions, stagedMutations, evidence, fingerprints, appendToolResult } = params;
  const evidenceId = runtimeV2ChildEvidenceId(job, params.evidenceOrdinal);
  const path = call.arguments.path;
  const finishStage = progress.beginTool(
    call.name,
    typeof path === "string" && job.allowedPaths.includes(path) ? path : undefined,
  );
  let stage;
  try {
    stage = await stageRuntimeV2ChildMutation({
      ports,
      job,
      call,
      observedVersions,
      evidenceId,
    });
  } finally {
    finishStage();
  }
  if (!stage.allowed || !stage.staged) {
    appendToolResult(call.id, stage.message);
    return { progressed: false };
  }
  const upsert = upsertStagedChildMutation(stagedMutations, stage.staged);
  if (!upsert.ok) {
    appendToolResult(call.id, upsert.message);
    return { progressed: false };
  }
  if (upsert.replacedEvidenceId) {
    const oldIndex = evidence.findIndex((item) => item.id === upsert.replacedEvidenceId);
    if (oldIndex >= 0) evidence.splice(oldIndex, 1);
  }
  const stagedEvidence: RuntimeV2EvidenceReference = {
    id: evidenceId,
    kind: "subagent",
    target: stage.staged.targets.join(", "),
    version: `staged:${runtimeV2EvidenceVersion(JSON.stringify({
      toolName: stage.staged.toolName,
      targets: stage.staged.targets,
      baseVersions: stage.staged.baseVersions,
    }))}`,
  };
  evidence.push(stagedEvidence);
  fingerprints.add(`${stagedEvidence.kind}:${stagedEvidence.target}:${stagedEvidence.version}`);
  const allStaged = allAllowedTargetsStaged(job.allowedPaths, stagedMutations);
  const remainingTargets = job.allowedPaths.filter((allowed) =>
    !stagedMutations.some((staged) =>
      staged.targets.some((target) => runtimeV2SubagentPathsOverlap(allowed, target)),
    ),
  );
  const frontierNote = allStaged
    ? "All assigned target files are now staged. Do not call additional tools unless correcting a defect in a staged target; return your concise final summary now citing the staged evidence id(s)."
    : remainingTargets.length > 0
      ? `Remaining un-staged allowed targets: ${remainingTargets.join(", ")}. Stage them or conclude with your staged evidence id(s).`
      : "";
  appendToolResult(call.id, frontierNote ? `${stage.message}\n${frontierNote}` : stage.message);
  ports.logStoreEvent("runtime_v2_subagent_mutation_staged", {
    turnId: job.run.turnId,
    runId: job.run.runId,
    jobId: job.id,
    evidenceId,
    operation: job.implementationOperation,
    toolName: stage.staged.toolName,
    targets: stage.staged.targets,
  });
  return { progressed: true };
}
