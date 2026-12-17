import { ModelLaneResourceInterruption } from "../../lib/modelLaneCoordinator";
import { classifyProviderRequestFailure } from "../../lib/providerRequestFailure";
import {
  compileRuntimeV2SubagentTextReport,
  runtimeV2SubagentFailureSummary,
  runtimeV2SubagentResourceReason,
  type RuntimeV2EvidenceReference,
  type RuntimeV2SubagentJob,
} from "../../lib/runtime-v2";
import { runtimeV2ChildDeadlineExceeded } from "./executionSubagentPolicy";
import type { RuntimeV2ChildResult, RuntimeV2StagedChildMutation } from "./executionTypes";

/** Return the interruption error only when the class exists in the loaded module graph. */
export function asModelLaneResourceInterruption(error: unknown): ModelLaneResourceInterruption | null {
  return typeof ModelLaneResourceInterruption === "function" &&
      error instanceof ModelLaneResourceInterruption
    ? error
    : null;
}

export function completedChildResult(input: {
  readonly job: RuntimeV2SubagentJob;
  readonly summary: string;
  readonly inheritedEvidence: readonly RuntimeV2EvidenceReference[];
  readonly evidence: readonly RuntimeV2EvidenceReference[];
  readonly sourceEvidenceIds: ReadonlySet<string>;
  readonly stagedMutations: readonly RuntimeV2StagedChildMutation[];
}): RuntimeV2ChildResult {
  const report = compileRuntimeV2SubagentTextReport({
    summary: input.summary,
    evidence: input.evidence,
    inheritedEvidence: input.inheritedEvidence,
    sourceEvidence: input.evidence.filter((item) => input.sourceEvidenceIds.has(item.id)),
  });
  return {
    job: input.job,
    status: "completed",
    summary: report.summary,
    report,
    inheritedEvidence: input.inheritedEvidence,
    evidence: input.evidence,
    stagedMutations: input.stagedMutations,
  };
}

/** Build the terminal degraded/canceled/failed child result and close child telemetry. */
export function childFailureResult(input: {
  readonly job: RuntimeV2SubagentJob;
  readonly language: "zh" | "en";
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
  readonly recoveryStalled: boolean;
  readonly reasonCode?: RuntimeV2ChildResult["reasonCode"];
  readonly evidence: readonly RuntimeV2EvidenceReference[];
  readonly inheritedEvidence: readonly RuntimeV2EvidenceReference[];
  readonly error?: unknown;
  readonly telemetry?: { closedAt: number | null };
  readonly now: number;
}): RuntimeV2ChildResult {
  const deadlineExceeded = runtimeV2ChildDeadlineExceeded({ signal: input.signal, deadlineAt: input.deadlineAt });
  const canceled = input.signal.aborted && !deadlineExceeded;
  const reasonCode = canceled || deadlineExceeded ? undefined : input.reasonCode;
  const interruption = canceled ? null : asModelLaneResourceInterruption(input.error);
  const resource = interruption?.causeKind;
  const resourceReason = interruption ? runtimeV2SubagentResourceReason(interruption.reason) : undefined;
  const requestRejected = !canceled && !resource && classifyProviderRequestFailure(input.error)?.kind === "rejected";
  const status = canceled ? "canceled" : resource || input.evidence.length > 0 ? "degraded" : "failed";
  if (input.telemetry) input.telemetry.closedAt = input.now;
  return {
    job: input.job,
    status,
    ...(reasonCode ? { reasonCode } : {}),
    ...(resource ? { resourceInterruption: resource } : {}),
    ...(resourceReason ? { resourceInterruptionReason: resourceReason } : {}),
    summary: (requestRejected ? "模型服务拒绝了子任务请求。" : "") + runtimeV2SubagentFailureSummary({
      canceled,
      recoveryStalled: input.recoveryStalled,
      reasonCode,
      deadlineExceeded,
      resource,
      resourceReason,
      language: input.language,
      evidence: input.evidence,
    }),
    report: null,
    inheritedEvidence: input.inheritedEvidence,
    evidence: input.evidence,
  };
}
