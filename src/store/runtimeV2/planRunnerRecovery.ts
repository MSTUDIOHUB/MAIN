import type { AgentMessage } from "../../lib/agentMessages";
import { buildPlanDecisionJournal, hasConfirmedPlanInterview } from "../../lib/planDecisionJournal";
import type { RuntimeRunSettlement } from "../../lib/runtimeRunSettlement";
import {
  WORK_PLAN_V1_SCHEMA_VERSION,
  type RuntimeV2NormalizedProviderResult,
  type RuntimeV2RunIdentity,
  type SealedWorkPlanV1,
  type TurnAggregateV1,
  type WorkPlanRuntimeEvidence,
} from "../../lib/runtime-v2";
import { upsertRuntimeV2ContextAnchor } from "./executionProviderHistory";
import type { RuntimeV2LiveExecutionState } from "./executionTypes";
import { appendPlanToolResult } from "./planHistory";
import { settlePlanTool } from "./planEvidencePort";
import type { PlanLedger } from "./planLedger";
import { decodeStructuredPlanArguments, type PlanModelStage, type PlanProviderTransport } from "./planModelProtocol";
import type { RuntimeV2PlanRunnerInput } from "./planRunnerTypes";
import { assessPlanSubmission } from "./planSubmissionAssessment";
import {
  handleWorkPlanDraftRejection,
  prepareAdaptiveWorkPlanCandidate,
  type workPlanRecoveryWindow,
} from "./planVerificationControl";

export interface PlanRoundRecoveryState {
  readonly requiresInterviewBeforeSubmit: boolean;
  readonly nonNovelLoopNarrow: boolean;
  readonly unconfirmedSubmissionNarrow: boolean;
}

export function syncPlanRoundRecoveryAnchor(input: {
  readonly aggregate: TurnAggregateV1 | null;
  readonly run: RuntimeV2RunIdentity;
  readonly recovery: ReturnType<typeof workPlanRecoveryWindow>;
  readonly submissionRepairPending: boolean;
  readonly validationRepair: unknown;
  readonly validationDiscoveryFocus: boolean;
  readonly evidence: readonly WorkPlanRuntimeEvidence[];
  readonly live: RuntimeV2LiveExecutionState;
  readonly messages: AgentMessage[];
}): PlanRoundRecoveryState {
  const { aggregate, run, recovery, submissionRepairPending, validationRepair, validationDiscoveryFocus, evidence, live, messages } = input;
  const requiresInterviewBeforeSubmit =
    aggregate?.planInterviewMode === "grill_then_plan" &&
    !hasConfirmedPlanInterview(aggregate);
  const unconfirmedSubmissionRejections = recovery && requiresInterviewBeforeSubmit
    ? (aggregate?.events || []).filter((entry) =>
        entry.sequence >= recovery.startedSequence &&
        entry.type === "tool.completed" &&
        entry.run.runId === run.runId &&
        entry.status === "blocked" &&
        String(entry.modelContent || "").includes("requested interview needs a confirmed user answer"),
      ).length
    : 0;
  const nonNovelLoopNarrow = Boolean(
    recovery &&
    recovery.pressure.reason === "non_novel_evidence" &&
    recovery.pressure.occurrence >= 8 &&
    !submissionRepairPending &&
    !validationRepair &&
    !validationDiscoveryFocus &&
    (requiresInterviewBeforeSubmit || evidence.length > 0),
  );
  const unconfirmedSubmissionNarrow = requiresInterviewBeforeSubmit && unconfirmedSubmissionRejections >= 2;
  if (recovery) {
    const streak = recovery.pressure.occurrence;
    const nextAction = requiresInterviewBeforeSubmit
      ? (nonNovelLoopNarrow || unconfirmedSubmissionNarrow)
        ? "Discovery and WorkPlan submission are paused until the required interview is answered. Call ask_plan_questions now."
        : "Name one concrete missing path, range or fact before another read; otherwise call ask_plan_questions to confirm user-owned decisions before submitting the WorkPlan."
      : nonNovelLoopNarrow
        ? "Discovery tools are paused because recent reads added no new evidence. Submit the complete WorkPlan from retained evidence or call ask_plan_questions if a consequential user decision remains."
        : "Name one concrete missing path, range or fact before another read; otherwise submit the plan from retained evidence.";
    upsertRuntimeV2ContextAnchor(live, {
      key: "plan-recovery",
      content: `The last request did not add new evidence or a valid WorkPlan (${recovery.pressure.reason}, streak ${streak}). ${nextAction} Cached or unchanged results are not progress.`,
    });
  } else {
    const index = messages.findIndex((message) => message.role === "system" && String(message.content).startsWith("[runtime-v2 context: plan-recovery]"));
    if (index >= 0) messages.splice(index, 1);
  }
  return { requiresInterviewBeforeSubmit, nonNovelLoopNarrow, unconfirmedSubmissionNarrow };
}

export function resolvePlanAlternateRecoveryTransport(input: {
  readonly requiresInterviewBeforeSubmit: boolean;
  readonly collaboration: Readonly<Record<string, unknown>>;
  readonly repetition?: { readonly kind: string; readonly from?: PlanProviderTransport; readonly to?: PlanProviderTransport } | null;
  readonly validationRepair?: { readonly reason?: string } | null;
  readonly stage: PlanModelStage;
  readonly turnId: string;
  readonly runId: string;
  readonly round: number;
  readonly evidenceCount: number;
  readonly logStoreEvent: (event: string, data?: Record<string, unknown>) => void;
}): {
  readonly stage: PlanModelStage;
  readonly compactRecovery: boolean;
  readonly explicitFallback: boolean;
  readonly synthesisTransport: PlanProviderTransport;
} {
  const { requiresInterviewBeforeSubmit, collaboration, repetition, validationRepair } = input;
  const stage: PlanModelStage = !requiresInterviewBeforeSubmit ? "synthesis" : input.stage;
  const compactRecovery = !requiresInterviewBeforeSubmit;
  const explicitFallback = !requiresInterviewBeforeSubmit;
  const collaborationPending = collaboration.collaborationRequired === true && collaboration.collaborationRequirementMet !== true;
  const repeatFrom: PlanProviderTransport = repetition?.kind === "alternate" && repetition.from ? repetition.from : "native_tool";
  const synthesisTransport: PlanProviderTransport = (collaborationPending || requiresInterviewBeforeSubmit)
    ? "native_tool"
    : repetition?.kind === "alternate" && !validationRepair && repetition.to
      ? repetition.to
      : "structured_response";
  input.logStoreEvent(
    validationRepair ? "runtime_v2_plan_validation_repair"
      : collaborationPending ? "runtime_v2_plan_provider_failed"
      : "runtime_v2_plan_provider_transport_fallback",
    {
      turnId: input.turnId, runId: input.runId, round: input.round,
      evidenceCount: input.evidenceCount, stage,
      ...(collaborationPending ? { transport: repeatFrom } : { from: repeatFrom, to: synthesisTransport }),
      reason: validationRepair ? validationRepair.reason ?? "repeated_rejected_candidate" : "visible_repetition",
      terminal: false,
      action: collaborationPending ? "retry_required_collaboration_with_bounded_output" : "continue_with_alternate_transport",
    },
  );
  return { stage, compactRecovery, explicitFallback, synthesisTransport };
}

export async function processPlanSubmissionToolCall(input: {
  readonly runner: RuntimeV2PlanRunnerInput;
  readonly ledger: PlanLedger;
  readonly run: RuntimeV2RunIdentity;
  readonly call: RuntimeV2NormalizedProviderResult["toolCalls"][number];
  readonly messages: AgentMessage[];
  readonly evidence: readonly WorkPlanRuntimeEvidence[];
  readonly objectiveText: string;
  readonly admittedCriterionIds: readonly string[];
  readonly revisionOf: { readonly id: string; readonly revision: number } | undefined;
  readonly executablePlanSelected: boolean;
  readonly verificationPolicy: Parameters<typeof prepareAdaptiveWorkPlanCandidate>[0]["verificationPolicy"];
  readonly draftOnlyRecovery?: boolean;
  readonly round: number;
}): Promise<
  | { readonly kind: "settled"; readonly settlement: RuntimeRunSettlement }
  | { readonly kind: "retry"; readonly synthesisRepair?: boolean }
  | { readonly kind: "sealed"; readonly sealedPlan: SealedWorkPlanV1 }
> {
  const { runner, ledger, run, call, messages, evidence, round, executablePlanSelected, verificationPolicy } = input;
  const candidate = decodeStructuredPlanArguments(call.arguments);
  if (!candidate || typeof candidate.planMarkdown !== "string" || !candidate.planMarkdown.trim()) {
    await settlePlanTool({ ledger, run, call, status: "failed" });
    appendPlanToolResult(messages, call.id, "WORK_PLAN_REJECTED: submit one JSON object with a non-empty planMarkdown body.");
    runner.logStoreEvent("runtime_v2_plan_submission_rejected", {
      turnId: run.turnId, runId: run.runId, round,
      detail: "submit one JSON object with a non-empty planMarkdown body",
      submissionChars: String(call.arguments || "").length,
    });
    await ledger.recordSoftSignal(run, "protocol_drift");
    return { kind: "retry", synthesisRepair: true };
  }
  const snapshot = ledger.snapshot()!;
  const decisionJournal = buildPlanDecisionJournal(snapshot);
  const providerEvent = [...snapshot.events].reverse().find(event => event.type === "provider.responded" &&
    event.result.toolCalls.some(item => item.id === call.id && item.name === call.name));
  const priorReceipt = !!(providerEvent && snapshot.events.some(event => event.type === "tool.completed" && event.sequence > providerEvent.sequence &&
    snapshot.events.some(command => command.type === "command.scheduled" && command.sequence > providerEvent.sequence &&
      command.command.idempotencyKey === event.idempotencyKey && command.command.payload.toolCallId === call.id && command.command.payload.toolName === call.name)));
  const adaptive = prepareAdaptiveWorkPlanCandidate({
    candidate, aggregate: snapshot, executablePlanSelected,
    hasSourcePlanDraft: Boolean(runner.context.sourcePlanDraft),
    hasPlanPurpose: Boolean(runner.context.planPurpose),
    explicitAdmissionRequirements: runner.context.executeAdmission?.acceptanceCriteria.map(item => item.evidenceRequirement),
    verificationPolicy, phaseLanguage: runner.context.phaseLanguage,
  });
  const assessment = assessPlanSubmission({
    candidate: adaptive.candidate, evidence, objective: input.objectiveText, criterionIds: input.admittedCriterionIds,
    aggregate: snapshot, decisionJournal, requireBehavioralValidation: adaptive.requireBehavioralValidation,
    allowManualAdvisoryValidation: adaptive.allowManualAdvisoryValidation, revisionOf: input.revisionOf,
    ...(providerEvent ? { createdAt: providerEvent.at } : {}),
    collaborationRequired: (snapshot.subagentRequirement ?? runner.context.turnInputContextSignals?.subagentRequirement) === "required",
  });
  if (input.draftOnlyRecovery && assessment.kind === "reviewable") return { kind: "retry" };
  if (assessment.normalizationReasons.length) {
    runner.logStoreEvent("runtime_v2_plan_submission_normalized", {
      turnId: run.turnId, runId: run.runId, round, evidenceCount: evidence.length, reasons: assessment.normalizationReasons,
    });
  }
  if (assessment.kind === "draft") {
    const draftSettlement = await handleWorkPlanDraftRejection({
      runner, ledger, run, call, candidate: adaptive.candidate,
      diagnostics: assessment.diagnostics, normalizationReasons: assessment.normalizationReasons,
      decisionJournal, verificationPolicy, messages, round, priorReceipt, executablePlanSelected,
    });
    if (draftSettlement) return { kind: "settled", settlement: draftSettlement };
    return { kind: "retry", synthesisRepair: !executablePlanSelected };
  }
  const sealedPlan = assessment.sealedPlan;
  if (!priorReceipt) {
    await settlePlanTool({
      ledger, run, call, status: "succeeded",
      evidence: [{ id: `work-plan:${sealedPlan.id}:${sealedPlan.revision}`, kind: "tool", target: WORK_PLAN_V1_SCHEMA_VERSION, version: sealedPlan.digest }],
    });
  }
  return { kind: "sealed", sealedPlan };
}
