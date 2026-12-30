import { getRuntimeV2Checkpoint, createRuntimeV2CheckpointPort } from "./checkpointPort";
import { createRuntimeV2ProjectionPort } from "./projectionPort";
import { createRuntimeV2RunnerIdentity, createRuntimeV2RunnerSettlement } from "./executionRunnerIdentity";
import { resolveRuntimeV2ObjectiveAdmission } from "./submissionContext";
import { PlanLedger } from "./planLedger";
import { abortedAgentLoopOutcome, completedAgentLoopOutcome } from "../../lib/runOutcome";
import type { RuntimeV2PlanRunnerInput } from "./planRunnerTypes";
import { runPlanDocumentInterview } from "./planDocumentRunner";
import { inspectProjectInitTarget } from "../../lib/ipc";
import { normalizeNetworkRead } from "../../lib/networkRead";
import { projectWorkspaceIdentity } from "../../lib/projectInitIpc";
import { resolvePlanDocumentFromAggregate } from "../../lib/planDocumentRecords";
import { SUBMIT_PLAN_DOCUMENT } from "./planDocumentProtocol";
import { resolvePlanDocumentSaveRecovery } from "./planDocumentSavePort";
import { settlePlanPause } from "./planQuestionControl";
import { recoverRuntimeV2PlanCheckpointBoundary, restoreRuntimeV2PlanEmergencyTerminal } from "./planCheckpointRecovery";
import { latestPlanProviderRequestRejected, PLAN_PROVIDER_RECOVERY_STALLED, planProviderRecoveryStalled, planProviderRequestRejection } from "./planProviderFailure";

export function resolveWorkspacePlanInterview(input: RuntimeV2PlanRunnerInput): RuntimeV2PlanRunnerInput {
  // Explicit interviews on workspace plans use the same review path as
  // Plan + Ask. Existing checkpoints retain the original deliverable.
  if (input.context.runWorkspace && input.context.planPurpose === "plan" && !input.context.planInterviewMode &&
      !input.context.sourcePlanDraft && !input.context.approvedPlanContinuation &&
      !input.get().runtimeV2Checkpoints?.[input.context.turnId]) {
    return { ...input, context: { ...input.context, planPurpose: undefined, planInterviewMode: "grill_then_plan" } };
  }
  return input;
}

/** One durable interview owner, shared by conceptual plans and /规则 drafts. */
export async function runRuntimeV2PlanInterview(input: RuntimeV2PlanRunnerInput) {
  const state = input.get();
  const turn = state.conversationTurns?.find((item: any) => item.id === input.context.turnId);
  if (!turn) throw new Error("PLAN_INTERVIEW_TURN_MISSING");
  const identity = createRuntimeV2RunnerIdentity(state, input.context, turn);
  const existing = getRuntimeV2Checkpoint(state, identity.turn);
  // Executable draft continuations and interrupted draft saves are owned by
  // the WorkPlan runner. A saved draft must never become document success.
  if (input.context.sourcePlanDraft || input.context.approvedPlanContinuation || turn.approvedPlanContinuation || existing?.aggregate.events.some(event =>
    (event.type === "turn.admitted" && event.sourcePlanDraft) ||
    (event.type === "command.scheduled" && event.command.payload.planDraftMetadata))) return null;
  if (existing?.aggregate.sealedWorkPlan) return null;
  const questions = (existing?.aggregate.events || []).filter(event => event.type === "run.paused" && event.blocker.questionnaire);
  const interviewQuestions = questions.filter(event => event.type === "run.paused" && event.blocker.questionnaire?.purpose !== "plan_verification_confirmation");
  // Existing pre-interview WorkPlan checkpoints retain their original contract,
  // including workspace WorkPlan turns that voluntarily asked questions.
  // Questionnaire-free Global Plans that already received or started saving a
  // plan document must resume inside runPlanDocumentInterview (never WorkPlan).
  const hasDocumentInterviewTrace = Boolean(
    interviewQuestions.length > 0 ||
    resolvePlanDocumentFromAggregate(existing?.aggregate) ||
    (existing && resolvePlanDocumentSaveRecovery(existing.aggregate)) ||
    existing?.aggregate.pendingToolCalls.some(call => call.name === SUBMIT_PLAN_DOCUMENT) ||
    existing?.aggregate.events.some(event =>
      (event.type === "provider.responded" && event.result.toolCalls.some(call => call.name === SUBMIT_PLAN_DOCUMENT)) ||
      (event.type === "command.scheduled" && event.command.payload.toolName === SUBMIT_PLAN_DOCUMENT)
    ) ||
    (!input.context.runWorkspace && existing && !existing.aggregate.objective.acceptanceEvidenceRequirements?.length &&
      !existing.aggregate.events.some(event =>
        (event.type === "provider.responded" && event.result.toolCalls.some(call => call.name === "submit_runtime_v2_work_plan")) ||
        (event.type === "command.scheduled" && event.command.payload.runtimeOwnedPlanArtifact === true)
      ))
  );
  // An Ask-only turn shares the read-only owner and questionnaire ledger,
  // but has no document deliverable. Preserve historical document choices.
  const interviewMode = existing ? existing.aggregate.planInterviewMode : input.context.planInterviewMode;
  const askOnly = interviewMode === "grill" && !existing?.aggregate.planPurpose;
  if (!askOnly && existing && !existing.aggregate.planPurpose && (input.context.runWorkspace || !hasDocumentInterviewTrace)) return null;
  const hasExplicitInterview = Boolean(
    existing?.aggregate.planPurpose ||
    input.context.planPurpose ||
    interviewQuestions.length > 0,
  );
  // Ordinary workspace /plan runs go directly to the unified WorkPlan runner,
  // where the model decides whether genuine ambiguity warrants ask_plan_questions.
  if (!askOnly && !hasExplicitInterview && input.context.runWorkspace) return null;
  const resolvedPurpose = askOnly || interviewMode === "grill_then_plan" ? undefined : existing
    ? existing.aggregate.planPurpose || (interviewQuestions.length > 0 ? "plan" : undefined)
    : input.context.planPurpose;
  input = {
    ...input,
    context: {
      ...input.context,
      ...(resolvedPurpose ? { planPurpose: resolvedPurpose } : { planPurpose: undefined }),
      planInterviewMode: interviewMode,
      workspaceInstructionContext: existing?.aggregate.workspaceInstructionContext ?? input.context.workspaceInstructionContext,
      knowledgeContext: existing ? existing.aggregate.knowledgeContext : input.context.knowledgeContext,
    },
  };
  const ledger = new PlanLedger(identity.turn, createRuntimeV2CheckpointPort({ ...input, scopeKey: input.context.runScopeKey, sessionId: input.context.runSessionId }),
    createRuntimeV2ProjectionPort({ ...input, language: input.context.phaseLanguage, nextTaskId: () => input.get()._nextTaskId() }), existing || null, input.logStoreEvent);
  const recovery = { runner: input, ledger, run: identity.run };
  const emergency = await restoreRuntimeV2PlanEmergencyTerminal(recovery);
  if (emergency) return emergency;
  try {
  if (!existing) {
    const admission = resolveRuntimeV2ObjectiveAdmission(input.context, turn.userPrompt);
    await ledger.append({ type: "turn.admitted", turn: identity.turn, strategy: "plan", ...(input.context.planPurpose ? { planPurpose: input.context.planPurpose } : {}), ...(typeof input.context.workspaceInstructionContext === "string" ? { workspaceInstructionContext: input.context.workspaceInstructionContext } : {}), ...(input.context.knowledgeContext ? { knowledgeContext: input.context.knowledgeContext } : {}), networkRead: normalizeNetworkRead(input.context.networkRead),
      ...(input.context.planInterviewMode ? { planInterviewMode: input.context.planInterviewMode } : {}),
      objective: admission.objective, constraints: admission.constraints, ...(admission.capabilityRestrictions !== undefined ? { capabilityRestrictions: admission.capabilityRestrictions } : {}), ...(admission.approvalRequiredCapabilities !== undefined ? { approvalRequiredCapabilities: admission.approvalRequiredCapabilities } : {}),
      acceptanceCriteria: admission.acceptanceCriteria.map(item => item.text), acceptanceCriterionIds: admission.acceptanceCriteria.map(item => item.id),
      ...(admission.acceptanceCriteria.some(item => item.evidenceRequirement) ? { acceptanceEvidenceRequirements: admission.acceptanceCriteria.map(item => item.evidenceRequirement ?? null) } : {}),
      subagentRequirement: input.context.turnInputContextSignals.subagentRequirement || "optional" });
  }
  if (!ledger.snapshot()!.run) {
    await ledger.append({ type: "run.started", run: identity.run, phase: "planning", ...(Number.isFinite(input.lifecycleDeadlineAt) ? { lifecycleDeadlineAt: input.lifecycleDeadlineAt } : {}) });
  }
  if (ledger.snapshot()!.terminalOutcome) {
    const terminal = ledger.snapshot()!.terminalOutcome!;
    await ledger.finishTerminal({ run: identity.run, resultKind: terminal.resultKind, reason: terminal.reason });
    return createRuntimeV2RunnerSettlement(input.context, terminal.resultKind === "canceled" ? abortedAgentLoopOutcome(terminal.reason) : completedAgentLoopOutcome(terminal.reason, terminal.resultKind));
  }
  if (input.context.planPurpose === "rules" && !ledger.snapshot()!.events.some(event => event.type === "observation.recorded" && event.evidence.id === "rules-source-snapshot")) {
    const admitted = ledger.snapshot()!.objective;
    if (!input.context.runWorkspace || admitted.capabilityRestrictions?.includes("workspace_read") || admitted.approvalRequiredCapabilities?.includes("workspace_read")) throw new Error("RULES_WORKSPACE_READ_REQUIRED");
    const source = await inspectProjectInitTarget(input.context.runWorkspace);
    await ledger.append({ type: "observation.recorded", run: identity.run,
      evidence: { id: "rules-source-snapshot", kind: "source", target: "AGENTS.md", version: source.contentVersion || "absent" },
      modelContent: JSON.stringify({ rulesInspection: { canonicalWorkspace: source.canonicalWorkspace, workspaceIdentity: projectWorkspaceIdentity(source.canonicalWorkspace), targetPath: source.targetPath, exists: source.exists, content: source.content, baseVersion: source.contentVersion } }) });
  }
  const paused = await settlePlanPause(input, ledger, identity.run);
  if (paused) return paused;
  const initial = questions[0];
  const confirmed = ledger.snapshot()!.events.find(event => event.type === "run.decision_recorded" && initial?.type === "run.paused" && event.requestId === initial.blocker.requestId);
  if (!askOnly && initial?.type === "run.paused" && initial.blocker.questionnaire?.purpose === "plan_confirmation" && confirmed?.type === "run.decision_recorded" && confirmed.answer?.answers.find(answer => answer.questionId === "result_kind")?.selectedValues.includes("executable")) return null;
  return await runPlanDocumentInterview({ input, ledger, turn: identity.turn, run: identity.run, objective: turn.userPrompt });
  } catch (error) {
    if (!ledger.snapshot()?.run) throw error;
    const settlement = await recoverRuntimeV2PlanCheckpointBoundary({ ...recovery, error, canUseReservedTerminal: true });
    if (settlement) return settlement;
    const canceled = input.context.abortCtrl.signal.aborted;
    let reason = "计划访谈未能完成；已保留原始目标、问题与已确认答案。";
    if (canceled) reason = "用户停止了计划访谈。";
    else if (latestPlanProviderRequestRejected(ledger.snapshot(), identity.run)) reason = planProviderRequestRejection(input.context.phaseLanguage).reason;
    else if (error instanceof Error && error.message === PLAN_PROVIDER_RECOVERY_STALLED) reason = planProviderRecoveryStalled(input.context.phaseLanguage).reason;
    input.logStoreEvent("runtime_v2_plan_interview_failed", { turnId: identity.turn.turnId, error: String(error) });
    try {
      await ledger.finishTerminal({ run: identity.run, resultKind: canceled ? "canceled" : "error", reason });
    } catch (error) {
      const terminal = await recoverRuntimeV2PlanCheckpointBoundary({ ...recovery, error });
      if (terminal) return terminal;
      throw error;
    }
    return createRuntimeV2RunnerSettlement(input.context, canceled ? abortedAgentLoopOutcome(reason) : completedAgentLoopOutcome(reason, "error"));
  }
}
