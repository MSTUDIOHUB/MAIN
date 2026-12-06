import { buildPlanExecutionInstructionHash } from "./planApprovalIdentity";
import { PLAN_LIFECYCLE_SCHEMA_VERSION, isPlanApprovalLeaseBoundToState, reducePlanLifecycle, type PlanLifecycleState } from "./planLifecycle";
import type { PlanApprovalHandoff } from "./sessionTypes";

export type PlanAutoResumeIssueResult =
  | Readonly<{
      ok: true;
      lifecycle: PlanLifecycleState;
      handoff: PlanApprovalHandoff;
    }>
  | Readonly<{
      ok: false;
      reason: string;
    }>;

export type PlanExplicitResumeIssueResult = PlanAutoResumeIssueResult;

/** Issue a child execution attempt from one exact structured action decision. */
export function issuePlanExplicitResumeAttempt(input: {
  lifecycle: PlanLifecycleState;
  instruction: string;
  executionRunId: string;
  executionLeaseId: string;
  authorization: {
    kind: "action_decision" | "workspace_turn";
    turnId: string;
    runId: string;
    requestId: string;
  };
  issuedAt: number;
}): PlanExplicitResumeIssueResult {
  const lifecycle = input.lifecycle;
  if (
    lifecycle.status !== "paused" ||
    !lifecycle.approvalLease ||
    !lifecycle.planTurnId ||
    !lifecycle.artifactIdentity ||
    !isPlanApprovalLeaseBoundToState(lifecycle)
  ) {
    return { ok: false, reason: "plan_execution_not_paused" };
  }
  const requiredParts = [
    input.instruction,
    input.executionRunId,
    input.executionLeaseId,
    input.authorization.turnId,
    input.authorization.runId,
    input.authorization.requestId,
  ];
  if (requiredParts.some((value) => !String(value || "").trim())) {
    return { ok: false, reason: "invalid_explicit_resume_identity" };
  }
  const attempt = lifecycle.lastIssuedAttempt + 1;
  const instructionHash = buildPlanExecutionInstructionHash(input.instruction);
  const parentRunId = lifecycle.execution?.runId || lifecycle.approvalLease.approvalRunId;
  const executionLease = {
    schemaVersion: PLAN_LIFECYCLE_SCHEMA_VERSION,
    executionLeaseId: input.executionLeaseId,
    approvalLeaseId: lifecycle.approvalLease.leaseId,
    sessionKey: lifecycle.sessionKey,
    sessionEpoch: lifecycle.sessionEpoch,
    planTurnId: lifecycle.planTurnId,
    executionTurnId: input.authorization.turnId,
    executionRunId: input.executionRunId,
    parentRunId,
    attempt,
    issuedAt: input.issuedAt,
    reason: "explicit_resume" as const,
    instructionHash,
    authorization: {
      kind: input.authorization.kind,
      sessionKey: lifecycle.sessionKey,
      sessionEpoch: lifecycle.sessionEpoch,
      turnId: input.authorization.turnId,
      runId: input.authorization.runId,
      requestId: input.authorization.requestId,
    },
  };
  const resumed = reducePlanLifecycle(lifecycle, {
    type: "resume_execution",
    expectedVersion: lifecycle.version,
    at: input.issuedAt,
    approvalLeaseId: lifecycle.approvalLease.leaseId,
    executionLease,
  });
  if (resumed.disposition === "rejected") {
    return { ok: false, reason: resumed.reason || "plan_explicit_resume_rejected" };
  }
  return {
    ok: true,
    lifecycle: resumed.state,
    handoff: {
      planTurnId: lifecycle.planTurnId,
      requestedAt: input.issuedAt,
      approvalLeaseId: lifecycle.approvalLease.leaseId,
      executionLeaseId: executionLease.executionLeaseId,
      sessionEpoch: lifecycle.sessionEpoch,
      reviewRequestId: lifecycle.approvalLease.requestId,
      executionTurnId: executionLease.executionTurnId,
      executionRunId: executionLease.executionRunId,
      executionAttempt: executionLease.attempt,
      executionInstructionHash: instructionHash,
      prompt: input.instruction,
      planRevision: lifecycle.artifactIdentity.revision,
      artifactHash: lifecycle.artifactIdentity.artifactHash,
      artifactPaths: [...lifecycle.artifactIdentity.artifactPaths],
      parentRunId: executionLease.parentRunId,
    },
  };
}
