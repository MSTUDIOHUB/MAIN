import { latestRuntimeV2Answer } from "../../lib/runtime/providerAnswer";
import { inspectUnitySourceFragment } from "../../lib/ipc";
import { cancelActiveRuntimeV2CommandJobs } from "./executionCommandJob";
import { abortedAgentLoopOutcome } from "../../lib/runOutcome";
import type { RuntimeRunSettlement } from "../../lib/runtimeRunSettlement";
import type { SubmitSessionPersistence } from "../persistSubmitRuntimeProjection";
import {
  RuntimeV2Controller,
  advanceRuntimeV2ProviderRecoveryStallLease,
  canFinalizeApprovedWorkPlanWithoutModel,
  countDistinctRuntimeV2EvidenceFacts,
  decideRuntimeV2ExecutePhaseTransition,
  deriveRuntimeV2ProviderRecoveryWindow,
  deriveRuntimeV2PlanExecutionCoverage,
  deriveRuntimeV2PlanSourceFreshness,
  deriveRuntimeV2ReviewDispositionLedger,
  hasCompletedRuntimeV2InitialObservation,
  isRuntimeV2TurnTerminallyClosed,
  runtimeV2DirectExecuteReadyForConclusion,
  runtimeV2CheckpointWriteFailureReason,
  summarizeRuntimeV2ExecuteEvidence,
  runtimeV2WorkspaceChangeReceipts,
  type RuntimeV2EmergencyTerminalReasonCode,
  type RuntimeV2ProviderRecoveryStallLease,
} from "../../lib/runtime";
import { isWorkspaceMutationToolName } from "../../lib/workspaceMutationTools";
import { runtimeV2DirectExecuteContractCoverage } from "../../lib/runtime";
import { deriveRuntimeV2ExecutionContract } from "./executionContract";
import { approvedPlanExecutionRepair, retryableUnityEditorCheck, unresolvedUnityEditorCheck } from "../../lib/runtime/unityCompilation";
import { runtimeV2UnityPlayModeUnavailable } from "../../lib/runtime/unityPlayMode";
import { normalizeNetworkRead } from "../../lib/networkRead";
import { subagentDispatchCapacity } from "../../lib/runtime/automaticSubagents";
import { resolveFreshSubagentCapacityPolicy } from "../../lib/subagents";
import { watchRuntimeV2ExecutionCancellation } from "./executionCancellation";
import {
  createRuntimeV2CheckpointPort,
  getRuntimeV2Checkpoint,
  getRuntimeV2EmergencyTerminalEnvelope,
} from "./checkpointPort";
import {
  createRuntimeV2LiveExecutionState,
  createRuntimeV2ProviderPort,
  createRuntimeV2SchedulerPort,
  createRuntimeV2ToolPort,
} from "./executionPorts";
import { runtimeV2ExecuteAcceptanceEvidenceRequirements } from "./executionAcceptance";
import {
  runtimeV2DirectUnityCSharpSettlement,
  runtimeV2ExecutionRecoveryBlocker,
  concludeRuntimeV2ChecklistStall,
  runtimeV2ExecuteTerminalDecision,
  runtimeV2PhaseTransitionMessage,
  recoverRuntimeV2Validation,
} from "./executionOutcome";
import {
  createRuntimeV2RunnerIdentity,
  createRuntimeV2RunnerSettlement,
  runtimeV2TerminalOutcomeToLegacy,
  createRuntimeV2RunnerIdFactory,
  findRuntimeV2RunnerTurn,
} from "./executionRunnerIdentity";
import { createRuntimeV2ProjectionPort } from "./projectionPort";
import {
  restoreRuntimeV2ExecuteEmergencyTerminal,
  settleExecuteCheckpointBoundary,
} from "./executeCheckpointRecovery";
import { verifyRuntimeV2TerminalProjectionPublished } from "./terminalViewPublication";
import { runtimeV2TurnVisualAttachments } from "./executionValidationVisual";
import { restoreRuntimeV2SkillHistory } from "./executionSkillHistory";
import { appendRuntimeV2ToolResultHistory, restoreRuntimeV2ExecutionHistory } from "./executionProviderHistory";
import { UNCERTAIN_EFFECT_NOTICE } from "../../lib/runtime/effectDispatch";
import { projectFiniteValidationCommands } from "./executionProviderContext";
import { isProjectBaselineForWorkspace } from "../../lib/workspaceAdmission";
import { pausedAgentLoopOutcome } from "../../lib/runOutcome";
import { finishPendingExecutionVerification, projectRuntimeV2ExecutionBlocker } from "./executionBlocker";
import { pendingExecutionQuestion } from "./executionQuestionControl";
import { admitExecuteSessionSourceCarryover } from "./sessionSourceCarryover";
import { createRuntimeV2PlanReviewCommit, resolveApprovedRuntimeV2WorkPlanFromAggregate } from "./workPlanAdapter";
import { deriveProactiveCollaboration } from "./proactiveSubagents";
import { isRuntimeV2EditorDiagnosticRepair } from "../../lib/runtime/editorConsoleEvidence";
import { checkApprovedPlanArtifact, checkCarriedWorkPlanTargets, resolveApprovedWorkPlanContinuation, verifyApprovedWorkPlanContinuation } from "./approvedPlanContinuation";
import { resolveRuntimeV2ObjectiveAdmission, type RuntimeV2SubmissionContext } from "./submissionContext";

type StoreGet = () => any;
type StoreSet = (patchOrUpdater: any) => void;

export interface RuntimeV2ExecuteRunnerInput {
  readonly get: StoreGet;
  readonly set: StoreSet;
  readonly context: RuntimeV2SubmissionContext;
  readonly getSessionRevisionToken: () => unknown;
  readonly sanitizeTaskBlocksForPersist: (blocks: any[]) => any[];
  readonly buildSessionRuntimeSnapshot: (state: any) => unknown;
  readonly publishOwnerScopedRuntimeProjection: (input: {
    projectedState: any;
    durableState?: any;
    scopeKey: string;
    sessionId: number | string | null | undefined;
    expectedRevisionToken: unknown;
  }) => { published: boolean; disposition: string };
  readonly persistSessionRecord: SubmitSessionPersistence;
  readonly appendCheckpointEvent?: Parameters<typeof createRuntimeV2CheckpointPort>[0]["appendCheckpointEvent"];
  readonly logStoreEvent: (event: string, data?: Record<string, unknown>) => void;
}

/** Production adapter shared by visible Execute Turns, approved Plan
 * continuations, and internal Goal slices. */
export async function runSubmitRuntimeV2Execute(
  input: RuntimeV2ExecuteRunnerInput,
): Promise<RuntimeRunSettlement> {
  const initialState = input.get();
  const turn = findRuntimeV2RunnerTurn(initialState, input.context.turnId);
  if (!turn) throw new Error(`RUNTIME_V2_TURN_MISSING:${input.context.turnId}`);
  const identity = createRuntimeV2RunnerIdentity(
    initialState,
    input.context,
    turn,
  );
  const live = createRuntimeV2LiveExecutionState();
  const nextId = createRuntimeV2RunnerIdFactory();
  const checkpoint = createRuntimeV2CheckpointPort({
    get: input.get,
    set: input.set,
    scopeKey: input.context.runScopeKey,
    sessionId: input.context.runSessionId,
    getSessionRevisionToken: input.getSessionRevisionToken,
    sanitizeTaskBlocksForPersist: input.sanitizeTaskBlocksForPersist,
    buildSessionRuntimeSnapshot: input.buildSessionRuntimeSnapshot,
    persistSessionRecord: input.persistSessionRecord,
    appendCheckpointEvent: input.appendCheckpointEvent,
    publishOwnerScopedRuntimeProjection: input.publishOwnerScopedRuntimeProjection,
    logStoreEvent: input.logStoreEvent,
  });
  const existing = getRuntimeV2Checkpoint(initialState, identity.turn);
  const requestedContinuation = input.context.approvedPlanContinuation || turn.approvedPlanContinuation;
  const continuationReference = requestedContinuation?.revise ? undefined : requestedContinuation;
  const continuationSource = continuationReference && resolveApprovedWorkPlanContinuation(initialState, continuationReference, identity.turn);
  input = { ...input, context: { ...input.context,
    networkRead: normalizeNetworkRead(existing ? existing.aggregate.networkRead : turn.networkRead),
    ...(existing ? { knowledgeContext: existing.aggregate.knowledgeContext,
      workspaceInstructionContext: existing.aggregate.workspaceInstructionContext ?? input.context.workspaceInstructionContext } : {}) } };
  if (existing && !existing.aggregate.terminalOutcome) restoreRuntimeV2ExecutionHistory(live, existing.aggregate);
  const signal = input.context.abortCtrl.signal;
  const cancellation = watchRuntimeV2ExecutionCancellation(identity.turn, signal, input.get);
  const projection = createRuntimeV2ProjectionPort({
    get: input.get,
    set: input.set,
    nextTaskId: () => input.get()._nextTaskId(),
    language: input.context.phaseLanguage,
    logStoreEvent: input.logStoreEvent,
    getValidationVisualAttachments: (aggregate) => runtimeV2TurnVisualAttachments(
      aggregate, identity.run, live, input.context.phaseLanguage,
    ),
  });
  const recoveryInput = {
    runner: input,
    identity,
    checkpointPort: checkpoint,
    projectionPort: projection,
    cancellation,
  };
  let providerRecoveryLease: RuntimeV2ProviderRecoveryStallLease | null = null;
  let recordUserWait: (commandKey: string, requestId: string, waiting: boolean) => Promise<void> = async () => {};
  const executionPorts = {
    recordUserWait: (commandKey: string, requestId: string, waiting: boolean) => recordUserWait(commandKey, requestId, waiting),
    get: input.get,
    set: input.set,
    context: input.context,
    live,
    nextId,
    now: Date.now,
    logStoreEvent: input.logStoreEvent,
  };
  const controller = new RuntimeV2Controller({
    checkpoint,
    provider: createRuntimeV2ProviderPort(executionPorts),
    tool: createRuntimeV2ToolPort(executionPorts),
    scheduler: createRuntimeV2SchedulerPort(executionPorts),
    projection,
    clockId: { now: Date.now, nextId, nextIdempotencyKey: ({ run, kind }) => `${run.runId}:${kind}:${nextId("idempotency")}` },
  }, existing ? { aggregate: existing.aggregate, revision: existing.revision } : undefined, {
    abortSignal: signal,
    isExternalCancellationPending: cancellation.isPending,
    language: input.context.phaseLanguage,
    onUncertainEffect: command => appendRuntimeV2ToolResultHistory(live, String(command.payload.toolCallId || ""), UNCERTAIN_EFFECT_NOTICE),
    logEvent: input.logStoreEvent,
  });
  recordUserWait = (commandKey, requestId, waiting) => controller.recordUserWait(commandKey, requestId, waiting);

  try {
    const emergencyTerminal =
      getRuntimeV2EmergencyTerminalEnvelope(
        initialState,
        identity.turn,
      );
    const restoredSettlement = await restoreRuntimeV2ExecuteEmergencyTerminal(recoveryInput);
    if (restoredSettlement) {
      return restoredSettlement;
    }
    if (
      (existing && existing.aggregate.run?.identity.runId !== identity.run.runId) ||
      (emergencyTerminal && emergencyTerminal.run.runId !== identity.run.runId)
    ) {
      // The current harness generation cannot safely adopt an old effect run
      // whose UI owner is no longer current. Let the outer bootstrap finalizer
      // create a truthful recovery conclusion instead of replaying it twice.
      input.logStoreEvent("runtime_v2_stale_checkpoint_quarantined", {
        turnId: identity.turn.turnId,
        requestedRunId: identity.run.runId,
        checkpointRunId: existing?.aggregate.run?.identity.runId || emergencyTerminal?.run.runId || null,
        revision: existing?.revision ?? emergencyTerminal?.lastRevision ?? 0,
      });
      throw new Error("RUNTIME_V2_STALE_RUN_CHECKPOINT: checkpoint belongs to a different harness run.");
    }
    if (!existing) {
      const admission = resolveRuntimeV2ObjectiveAdmission(
        input.context,
        turn.userPrompt,
      );
      input.logStoreEvent("runtime_v2_execute_admitted", {
        turnId: identity.turn.turnId,
        runId: identity.run.runId,
        sessionKey: identity.turn.sessionKey,
        workspaceKey: identity.turn.workspaceKey,
        strategy: continuationReference ? "plan" : "execute",
        completionRequirement: continuationReference ? null : admission.completionRequirement?.kind || null,
      });
      await controller.admit({
        turn: identity.turn,
        run: identity.run,
        strategy: continuationReference ? "plan" : "execute",
        objective: continuationSource ? continuationSource.aggregate.objective.text : admission.objective,
        desktopValidationRequested: admission.desktopValidationRequested,
        subagentRequirement: input.context.turnInputContextSignals?.subagentRequirement,
        completionRequirement: continuationSource ? undefined : admission.completionRequirement,
        networkRead: input.context.networkRead,
        knowledgeContext: input.context.knowledgeContext,
        workspaceInstructionContext: input.context.workspaceInstructionContext,
        capabilityRestrictions: admission.capabilityRestrictions,
        approvalRequiredCapabilities: admission.approvalRequiredCapabilities,
        constraints: continuationSource ? continuationSource.aggregate.objective.constraints : admission.constraints,
        acceptanceCriteria: continuationSource ? continuationSource.aggregate.objective.acceptanceCriteria : admission.acceptanceCriteria.map(
          (criterion) => criterion.text,
        ),
        acceptanceCriterionIds: continuationSource ? continuationSource.aggregate.objective.acceptanceCriterionIds : admission.acceptanceCriteria.map(
          (criterion) => criterion.id,
        ),
        acceptanceEvidenceRequirements:
          continuationSource ? continuationSource.aggregate.objective.acceptanceEvidenceRequirements : runtimeV2ExecuteAcceptanceEvidenceRequirements(
            admission.acceptanceCriteria,
          ),
        initialPhase: continuationReference ? "planning" : isProjectBaselineForWorkspace(input.context.projectBaselineContext, input.context.runWorkspace || "") || admission.capabilityRestrictions?.includes("workspace_read") || admission.approvalRequiredCapabilities?.includes("workspace_read") ? "observing" : "preparing",
      });
      await admitExecuteSessionSourceCarryover({ state: input.get(), sessionKey: identity.turn.sessionKey, workspaceKey: identity.turn.workspaceKey, turnId: identity.turn.turnId, runId: identity.run.runId, sourceTurnId: input.context.sourceInvestigationTurnId, sessionEpoch: identity.turn.sessionEpoch, capabilityRestrictions: admission.capabilityRestrictions, approvalRequiredCapabilities: admission.approvalRequiredCapabilities, live, signal: input.context.abortCtrl.signal, recordObservation: (evidence) => controller.recordObservation(evidence), logStoreEvent: input.logStoreEvent });
      const { runWorkspace, projectBaselineContext } = input.context;
      if (!continuationReference && runWorkspace &&
          !admission.capabilityRestrictions?.includes("workspace_read") &&
          !admission.approvalRequiredCapabilities?.includes("workspace_read") &&
          isProjectBaselineForWorkspace(projectBaselineContext, runWorkspace) &&
          projectBaselineContext.topology.some(entry => entry.kind === "directory" && /^(Assets|Packages)$/.test(entry.path)) &&
          !projectBaselineContext.anchors.some(anchor => anchor.path === "ProjectSettings/ProjectVersion.txt")) {
        const fragment = await inspectUnitySourceFragment(runWorkspace).catch(() => false);
        signal.throwIfAborted();
        if (fragment) {
          await controller.recordObservation({
            id: nextId("unity-project-layout"), kind: "tool", target: "ProjectSettings/ProjectVersion.txt", unityProjectFragment: true,
          });
          input.logStoreEvent("runtime_v2_unity_project_fragment_observed", {
            turnId: identity.turn.turnId, runId: identity.run.runId, projectRoot: ".",
          });
        }
      }
    } else if (existing.aggregate.terminalOutcome) {
      const terminal = existing.aggregate.terminalOutcome;
      let reasonCode: RuntimeV2EmergencyTerminalReasonCode | undefined;
      try {
        await controller.resumeTerminalProjection();
      } catch (error) {
        reasonCode = runtimeV2CheckpointWriteFailureReason(error) ?? "checkpoint_persist_failed";
      }
      if (reasonCode || !verifyRuntimeV2TerminalProjectionPublished(input.get(), identity.run, terminal)) {
        return await settleExecuteCheckpointBoundary(recoveryInput, {
          reasonCode: reasonCode ?? "checkpoint_persist_failed",
          hasMutation: runtimeV2WorkspaceChangeReceipts(existing.aggregate).length > 0,
        });
      }
      return createRuntimeV2RunnerSettlement(
        input.context,
        runtimeV2TerminalOutcomeToLegacy(terminal.resultKind, terminal.reason),
      );
    } else if (
      existing.migrationDisposition ===
        "active_uncontracted_mutation"
    ) {
      input.logStoreEvent(
        "runtime_v2_v3_uncontracted_mutation_quarantined",
        {
          turnId: identity.turn.turnId,
          runId: identity.run.runId,
          checkpointRevision: existing.revision,
        },
      );
      await controller.discardScheduledForMigration();
    } else if (
      existing.migrationDisposition === "active_unmodified"
    ) {
      input.logStoreEvent(
        "runtime_v2_v3_unmodified_reobserving",
        {
          turnId: identity.turn.turnId,
          runId: identity.run.runId,
          checkpointRevision: existing.revision,
          previousPhase: existing.aggregate.phase,
          discardedScheduledEffects:
            existing.aggregate.scheduledCommands.length,
        },
      );
      await controller.reobserveAfterLegacyMigration();
    }

    if (continuationReference && !controller.snapshot().aggregate?.terminalOutcome) {
      const current = controller.snapshot().aggregate!;
      const signal = input.context.abortCtrl.signal;
      const workspace = input.context.runWorkspace || "";
      const en = input.context.phaseLanguage === "en";
      const checkingStarted = Date.now();
      if (!continuationSource || !workspace ||
          current.objective.capabilityRestrictions?.includes("workspace_read") ||
          current.objective.approvalRequiredCapabilities?.includes("workspace_read")) {
        await controller.finishTerminal("blocked", en ? "The approved plan or permission for its file checks is no longer valid."
          : "原计划的批准记录或文件核对权限已失效，请在 Plan 面板复核。");
      } else if (approvedPlanExecutionRepair(continuationSource.aggregate)) {
        await controller.finishTerminal("blocked", en ? "Review the pending repair in the Plan panel before continuing."
          : "请先在 Plan 面板复核待批准的修复，再继续执行。");
      } else {
        const verified = current.workPlan?.status === "approved"
          ? { changed: [
              ...await checkApprovedPlanArtifact(continuationSource, signal),
              ...await checkCarriedWorkPlanTargets(current, workspace, signal),
            ] }
          : await verifyApprovedWorkPlanContinuation(continuationSource, workspace, signal);
        signal.throwIfAborted();
        if ("changed" in verified && verified.changed.length) {
          for (const [index, target] of verified.changed.entries()) {
            await controller.recordObservation({ id: `approved-plan-drift:${index}`, kind: "tool", target });
          }
          const heading = en ? "Review these changes before continuing the approved plan."
            : "继续执行前，请在 Plan 面板复核以下文件。";
          await controller.finishTerminal("blocked", heading, [heading, "", ...verified.changed.map(target => `- ${target}`)].join("\n"));
        } else if ("continuation" in verified &&
            !resolveApprovedWorkPlanContinuation(input.get(), continuationReference, identity.turn)) {
          await controller.finishTerminal("blocked", en ? "The approved plan changed during continuation checks."
            : "核对期间原计划的批准状态已变化，请在 Plan 面板复核。");
        } else if ("continuation" in verified) {
          const commit = current.planReviewCommit || createRuntimeV2PlanReviewCommit({
            plan: continuationSource.plan, turn: identity.turn, run: identity.run,
            requestId: `runtime-v2-plan-continuation:${identity.run.runId}`, createdAt: Date.now(),
          });
          if (!current.workPlan) await controller.commitPlanContinuationEvent({
            type: "work_plan.sealed", run: identity.run,
            workPlan: { ...commit.authority, status: "pending_review" },
            sealedPlan: continuationSource.plan, reviewCommit: commit, continuation: verified.continuation,
          });
          await controller.commitPlanContinuationEvent({
            type: "work_plan.approved", run: identity.run,
            workPlan: { ...commit.authority, status: "approved" },
            continuationApprovalId: verified.continuation.source.approvalEventId,
          });
        }
        const bound = controller.snapshot().aggregate;
        if (bound?.planContinuation && bound.phase === "preparing" && !bound.terminalOutcome) {
          await controller.changePhase("observing", "Approved WorkPlan continuation verified against current file versions.");
        }
      }
      input.logStoreEvent("approved_work_plan_continuation_checked", {
        turnId: identity.turn.turnId, runId: identity.run.runId,
        sourceTurnId: continuationReference.turn?.turnId ?? null, elapsedMs: Date.now() - checkingStarted,
        outcome: controller.snapshot().aggregate?.terminalOutcome?.resultKind ?? "verified",
      });
    }

    if (existing && !controller.snapshot().aggregate?.terminalOutcome &&
        existing.migrationDisposition !== "active_uncontracted_mutation" &&
        existing.migrationDisposition !== "active_unmodified") {
      restoreRuntimeV2SkillHistory(live, existing.aggregate, identity.run);
      input.logStoreEvent("runtime_v2_execute_resuming_scheduled", {
        turnId: identity.turn.turnId,
        runId: identity.run.runId,
        checkpointRevision: existing.revision,
        scheduledKind: existing.aggregate.scheduledCommands[0]?.kind || null,
      });
      await controller.restoreProactiveSubagents();
      await controller.resumeScheduled();
    }

    while (true) {
      const before = controller.snapshot().aggregate;
      if (!before || before.terminalOutcome) break;
      if (before.run?.status === "paused") {
        if (before.run.blocker?.decision && before.run.blocker.decision !== "stop") {
          await controller.resumeRun(before.run.blocker.requestId);
          if (before.run.blocker.decision === "recheck" && before.run.blocker.reasonCode !== "user_questionnaire") {
            live.messages.push({ role: "system", content: before.run.blocker.decisionSource === "editor_reconnected"
              ? "The exact project Editor became available. Recheck the committed files under the existing authority."
              : "The user requested a recheck of the paused prerequisite. Re-observe the exact prerequisite before retrying; no extra permissions or acceptance were granted." });
          }
          input.set((state: any) => ({ activeActionRequest: null, conversationTurns: state.conversationTurns.map((turn: any) => turn.id === before.turn.turnId ? { ...turn, status: "executing", runtimeOutcome: undefined } : turn) }));
          continue;
        }
        projectRuntimeV2ExecutionBlocker({ aggregate: before, get: input.get, set: input.set, language: input.context.phaseLanguage });
        return createRuntimeV2RunnerSettlement(input.context, pausedAgentLoopOutcome(before.run.blocker?.reasonCode || "action_required", "action_required"));
      }
      const question = pendingExecutionQuestion(before, input.context.phaseLanguage);
      if (question) {
        if (await controller.driveOnce({ joinBeforeUserInput: true })) continue;
        signal.throwIfAborted();
        await controller.pauseRun(question);
        continue;
      }
      const finishPending = finishPendingExecutionVerification(before, input.context.phaseLanguage);
      if (finishPending) {
        await controller.driveOnce(finishPending);
        continue;
      }
      const providerRecoveryWindow =
        deriveRuntimeV2ProviderRecoveryWindow(before);
      const providerRecoveryPressure =
        providerRecoveryWindow?.pressure || null;
      providerRecoveryLease = advanceRuntimeV2ProviderRecoveryStallLease({
        current: providerRecoveryLease,
        pressure: providerRecoveryPressure,
        startedAt: providerRecoveryWindow?.startedAt,
        now: Date.now(),
      });
      if (live.permissionRejection) {
        for (const [index, target] of (live.permissionRejection.continuationDriftTargets || []).entries()) {
          await controller.recordObservation({ id: `approved-plan-drift:${index}`, kind: "tool", target });
        }
        await controller.driveOnce({
          resultKind: "blocked",
          resultReason: live.permissionRejection.reason,
          finalMarkdown: live.permissionRejection.finalMarkdown,
        });
        continue;
      }
      const repair = approvedPlanExecutionRepair(before);
      if (repair) {
        const heading = input.context.phaseLanguage === "en"
          ? "The next fix requires a scoped Plan revision. Review it in the Plan panel."
          : "下一步需要修订已批准的范围，请在 Plan 面板复核。";
        await controller.driveOnce({ resultKind: "blocked", resultReason: heading,
          finalMarkdown: [heading, `\`${repair.target.replace(/\x60/g, "")}\``, repair.diagnostic].filter(Boolean).join("\n\n") });
        continue;
      }
      if (
        existing?.migrationDisposition ===
          "active_uncontracted_mutation"
      ) {
        await controller.driveOnce({
          resultKind: "partial",
          resultReason:
            "该在途 v3 Execute 已产生修改但没有执行契约；迁移不会补造授权或验收回执，现有修改已保留并以明确 partial 收口。",
        });
        if (controller.snapshot().aggregate?.terminalOutcome) break;
        continue;
      }
      if (
        before.strategy === "plan" &&
        before.workPlan?.status === "approved" &&
        !resolveApprovedRuntimeV2WorkPlanFromAggregate(before)
      ) {
        await controller.driveOnce({
          resultKind: "error",
          resultReason: "已批准 WorkPlan 的身份、内容摘要或投影绑定无法通过校验；运行时未执行未获授权的后续效果。",
        });
        if (controller.snapshot().aggregate?.terminalOutcome) break;
        continue;
      }
      if (
        before.strategy === "plan" &&
        before.workPlan?.status === "approved" &&
        runtimeV2WorkspaceChangeReceipts(before).length === 0
      ) {
        const freshness = deriveRuntimeV2PlanSourceFreshness(before);
        const invalidTargets = freshness
          ? [...freshness.staleTargets]
          : [];
        if (invalidTargets.length > 0) {
          await controller.invalidateWorkPlan(
            `source_version_changed:${invalidTargets.join(",")}`,
          );
          await controller.driveOnce({
            resultKind: "error",
            resultReason: `已批准计划的源文件版本发生变化或缺少可验证版本：${invalidTargets.join("、")}。本轮未执行过期修改，请重新审核更新后的计划。`,
          });
          if (controller.snapshot().aggregate?.terminalOutcome) break;
          continue;
        }
      }
      // Persist Editor checks and diagnostic reads before the next model or test action.
      const project = input.context.projectBaselineContext;
      if (!before.recovery.exhausted && await controller.driveOnce({
        checkUnityCompilation: true,
        unityProjectDetected: isProjectBaselineForWorkspace(project, input.context.runWorkspace || "") &&
          (project.anchors.some(anchor => anchor.path === "ProjectSettings/ProjectVersion.txt") ||
            project.topology.some(entry => /\.(?:csproj|slnx)$/i.test(entry.path)) &&
              project.topology.some(entry => entry.path === "Assets")),
      })) continue;
      const playModePending = runtimeV2UnityPlayModeUnavailable(before);
      const editorCheck = retryableUnityEditorCheck(before);
      const terminal = runtimeV2ExecuteTerminalDecision({
        aggregate: before,
        signal,
        language: input.context.phaseLanguage,
      });
      const activeRequest = input.get().activeActionRequest;
      const approvalPending = activeRequest?.kind === "tool_permission" && activeRequest.status === "pending" &&
        activeRequest.turnId === identity.turn.turnId && activeRequest.runId === identity.run.runId &&
        activeRequest.sessionKey === identity.turn.sessionKey;
      const autoFinish = !playModePending && !signal.aborted && !approvalPending && editorCheck?.result.kind === "csharp"
        ? runtimeV2DirectUnityCSharpSettlement(before, input.context.phaseLanguage, terminal) : null;
      if (autoFinish) {
        await controller.driveOnce(autoFinish);
        continue;
      }
      const validationPending = playModePending ?? (editorCheck && latestRuntimeV2Answer(before) ? editorCheck : undefined);
      if (validationPending && !before.pendingToolCalls.length && !before.scheduledCommands.length &&
          !input.context.abortCtrl.signal.aborted && !before.recovery.exhausted) {
        const en = input.context.phaseLanguage === "en";
        await controller.pauseRun({
          requestId: nextId("editor-verification"),
          reasonCode: "unity_editor_verification_pending",
          evidenceSequence: validationPending.sequence,
          message: playModePending
            ? en ? "The bound Editor did not provide the required PlayMode result." : "当前 Editor 未返回所需的 Play Mode 验证结果。"
            : en ? "The current Editor did not return a verified result." : "当前 Editor 未返回可核验结果。",
          options: ["recheck", "continue", "stop"],
          independentWork: ["report_pending_editor_verification"],
        });
        continue;
      }
      if (terminal) {
        await controller.driveOnce(terminal);
        if (controller.snapshot().aggregate?.terminalOutcome) break;
        continue;
      }
      const projectValidators = (before.phase === "validating" || before.phase === "acting") && !isRuntimeV2EditorDiagnosticRepair(before) &&
        latestRuntimeV2Answer(before) ? projectFiniteValidationCommands(input, before) : [];
      if (await recoverRuntimeV2Validation(controller, {
        aggregate: before, language: input.context.phaseLanguage,
        hasProjectValidation: projectValidators.length > 0, approvalPending,
      }, nextId)) continue;
      if (!signal.aborted && !approvalPending && await concludeRuntimeV2ChecklistStall(controller, {
        aggregate: before, pressure: providerRecoveryPressure, lease: providerRecoveryLease, now: Date.now(),
        turnId: identity.turn.turnId, runId: identity.run.runId, logStoreEvent: input.logStoreEvent,
      })) continue;
      const recoveryBlocker = !signal.aborted && !approvalPending && runtimeV2ExecutionRecoveryBlocker({ aggregate: before, pressure: providerRecoveryPressure,
        lease: providerRecoveryLease, now: Date.now(), language: input.context.phaseLanguage });
      if (recoveryBlocker) {
        input.logStoreEvent(recoveryBlocker.reason === "external_state_required" ? "runtime_v2_managed_session_wait" : "runtime_v2_provider_recovery_stall_reached", {
          turnId: identity.turn.turnId, runId: identity.run.runId, phase: before.phase, reason: recoveryBlocker.reason,
          occurrence: providerRecoveryPressure?.occurrence, recoveryStartedAt: providerRecoveryLease?.startedAt || null,
        });
        await controller.pauseRun({ requestId: nextId("execution-choice"), ...recoveryBlocker.blocker });
        continue;
      }
      const phaseTransition = decideRuntimeV2ExecutePhaseTransition(before, {
        isMutationToolName: isWorkspaceMutationToolName,
      });
      if (phaseTransition) {
        input.logStoreEvent("runtime_v2_phase_transition", {
          turnId: identity.turn.turnId,
          runId: identity.run.runId,
          from: phaseTransition.from,
          to: phaseTransition.to,
          reasonCode: phaseTransition.reason,
          evidenceCount: before.evidence.length,
          pendingToolCalls: before.pendingToolCalls.length,
          childStatuses: before.subagents.map((job) => job.status),
        });
        await controller.changePhase(
          phaseTransition.to,
          runtimeV2PhaseTransitionMessage(phaseTransition.reason),
        );
        continue;
      }
      if (
        before.phase === "preparing" &&
        hasCompletedRuntimeV2InitialObservation(before)
      ) {
        input.logStoreEvent("runtime_v2_phase_transition", {
          turnId: identity.turn.turnId,
          runId: identity.run.runId,
          from: "preparing",
          to: "observing",
          reasonCode: "initial_observation_committed",
          evidenceCount: before.evidence.length,
        });
        await controller.changePhase("observing", "初始准备已处理，继续获取本轮任务所需的信息。");
        continue;
      }
      const subagentPolicy = await resolveFreshSubagentCapacityPolicy(
        input.get().config,
      );
      const subagentPreference = input.context.turnInputContextSignals.subagentPreference;
      const capacity = subagentDispatchCapacity(subagentPolicy, subagentPreference, before.subagentRequirement);
      const tests = projectValidators.filter(option => option.capability === "test");
      const sameProject = new Set(projectValidators.map(check => check.manifestPath)).size === 1;
      const preferred = sameProject && tests.length === 1 ? tests[0] : projectValidators.length === 1 ? projectValidators[0] : undefined;
      const settledJobIds = [...live.childTelemetry].filter(([, telemetry]) => telemetry.closedAt !== null).map(([id]) => id);
      const drove = await controller.driveOnce({
        projectValidationRecovery: preferred,
        subagentPreference,
        subagentCapacity: capacity,
        subagentCapacityReason: subagentPolicy.subagentCapacityReason,
        subagentRequestMode: subagentPolicy.modelRequestMode,
        proactiveCollaboration: deriveProactiveCollaboration({ state: before, preference: subagentPreference,
          capacity, requestMode: subagentPolicy.modelRequestMode,
          baseline: input.context.projectBaselineContext, workspace: input.context.runWorkspace,
          language: input.context.phaseLanguage, now: Date.now() }),
        settledSubagentJobIds: settledJobIds,
        settledProactiveJobIds: settledJobIds,
      });
      if (!drove) {
        if (before.phase === "reviewing") {
          await controller.driveOnce({
            resultKind: "blocked",
            resultReason:
              "当前 WorkPlan 正在等待用户审批；运行时没有代替用户批准或扩大授权。",
          });
          continue;
        }
        throw new Error(
          `RUNTIME_V2_ACTIVE_DECISION_MISSING:${before.phase}`,
        );
      }
    }
    const final = controller.snapshot().aggregate?.terminalOutcome;
    const outcome = controller.snapshot().aggregate?.terminalOutcome;
    if (!final || !outcome) throw new Error("RUNTIME_V2_TERMINAL_PROJECTION_MISSING");
    const executionEvidence = summarizeRuntimeV2ExecuteEvidence(
      controller.snapshot().aggregate,
      { isMutationToolName: isWorkspaceMutationToolName },
    );
    const finalAggregate = controller.snapshot().aggregate!;
    const planCoverage =
      deriveRuntimeV2PlanExecutionCoverage(finalAggregate);
    const contractCoverage = !planCoverage && deriveRuntimeV2ExecutionContract(finalAggregate)
      ? runtimeV2DirectExecuteContractCoverage(finalAggregate)
      : null;
    const reviewLedger = deriveRuntimeV2ReviewDispositionLedger(finalAggregate);
    const concludeModelCalls = finalAggregate.events.filter(
      (event) =>
        event.type === "command.scheduled" &&
        event.command.kind === "request_model" &&
        event.command.payload.mode === "conclude",
    ).length;
    input.logStoreEvent("runtime_v2_execute_terminal", {
      turnId: identity.turn.turnId, runId: identity.run.runId, resultKind: outcome.resultKind, reason: outcome.reason,
      evidenceCount: countDistinctRuntimeV2EvidenceFacts(controller.snapshot().aggregate?.evidence || []),
      mutations: executionEvidence.mutationCount, passedValidations: executionEvidence.passedValidationCount,
      acceptanceValidation: runtimeV2DirectExecuteReadyForConclusion(finalAggregate),
      failedValidations: executionEvidence.failedValidationCount, stalledValidations: executionEvidence.stalledValidationCount,
      failedOperations: executionEvidence.failedOperationCount, failedProviderRequests: executionEvidence.failedProviderRequestCount,
      childRuns: controller.snapshot().aggregate?.subagents.length || 0, concludeModelCalls,
      zeroModelConclude: concludeModelCalls === 0 && canFinalizeApprovedWorkPlanWithoutModel(finalAggregate),
      reviewDeliveredCount: reviewLedger.reviewDeliveredCount, reviewAdoptedCount: reviewLedger.reviewAdoptedCount,
      reviewRepairedCount: reviewLedger.repairedFindings.length, reviewFalsifiedCount: reviewLedger.falsifiedFindings.length,
      reviewUnresolvedCount: reviewLedger.unresolvedFindings.length,
      executionAuthorityKind: planCoverage ? "work_plan" : "direct_execute",
      executionAuthorityId: finalAggregate.sealedWorkPlan?.id || finalAggregate.turn.turnId,
      verificationComplete: !unresolvedUnityEditorCheck(finalAggregate) && (planCoverage
        ? planCoverage.allMutationTargetsCovered && planCoverage.allRequiredValidationsPassed
        : executionEvidence.mutationCount > 0 && runtimeV2DirectExecuteReadyForConclusion(finalAggregate) && executionEvidence.failedValidationCount === 0),
      missingMutationTargets: planCoverage?.missingMutationTargets || contractCoverage?.pendingTargets || [],
      missingValidationIds: planCoverage?.missingRequiredValidationIndexes.map((index) => `work-plan-validation-${index + 1}`) ||
        contractCoverage?.missingValidationIndexes.map((index) => `execution-contract-validation-${index + 1}`) || [],
    });
    if (!verifyRuntimeV2TerminalProjectionPublished(input.get(), identity.run, outcome)) {
      return await settleExecuteCheckpointBoundary(recoveryInput, {
        reasonCode: "checkpoint_persist_failed",
        hasMutation: executionEvidence.mutationCount > 0,
      });
    }
    return createRuntimeV2RunnerSettlement(
      input.context,
      runtimeV2TerminalOutcomeToLegacy(outcome.resultKind, outcome.reason),
    );
  } catch (error) {
    const aggregate = controller.snapshot().aggregate;
    if (await cancellation.waitForTerminal()) {
      for (const childAbort of live.childAbortControllers.values()) {
        childAbort.abort("runtime_v2_parent_canceled");
      }
      input.logStoreEvent(
        "runtime_v2_execute_cancellation_terminal_observed",
        {
          turnId: identity.turn.turnId,
          runId: identity.run.runId,
          checkpointRevision: controller.snapshot().revision,
        },
      );
      return createRuntimeV2RunnerSettlement(
        input.context,
        abortedAgentLoopOutcome(
          "用户已停止本轮执行；取消事务已完成唯一终态收口。",
        ),
      );
    }
    if (
      aggregate?.run &&
      !isRuntimeV2TurnTerminallyClosed(aggregate)
    ) {
      for (const childAbort of live.childAbortControllers.values()) {
        childAbort.abort("runtime_v2_parent_infrastructure_failure");
      }
      const detail = (error instanceof Error
        ? error.message
        : String(error || "unknown error"))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 1_000);
      const hasMutation = runtimeV2WorkspaceChangeReceipts(aggregate).length > 0 || live.hasExecutedMutationEffect;
      const resultKind = input.context.abortCtrl.signal.aborted
        ? "canceled"
        : hasMutation
          ? "partial"
          : "error";
      const reason = input.context.abortCtrl.signal.aborted
        ? "用户已停止本轮执行；已保留此前提交的证据和修改。"
        : [
            "运行时执行异常，父任务已在同一检查点结束。",
            hasMutation
              ? "已保留实际修改，但未把未完成验收表述为成功。"
              : "本轮未形成可验收的实际修改。",
            detail ? `原因：${detail}` : "",
          ].filter(Boolean).join(" ");
      input.logStoreEvent("runtime_v2_execute_infrastructure_failure", {
        turnId: identity.turn.turnId,
        runId: identity.run.runId,
        resultKind,
        hasMutation,
        error: detail,
      });
      let terminalWriteError: unknown = null;
      if (!aggregate.terminalOutcome) {
        try {
          await controller.finishTerminal(resultKind, reason);
        } catch (terminalError) {
          terminalWriteError = terminalError;
        }
      } else {
        terminalWriteError = error;
      }
      if (terminalWriteError) {
        input.logStoreEvent(
          "runtime_v2_execute_infrastructure_terminal_failed",
          {
            turnId: identity.turn.turnId,
            runId: identity.run.runId,
            originalError: detail,
            terminalError: terminalWriteError instanceof Error
              ? terminalWriteError.message
              : String(terminalWriteError),
          },
        );
        const committedTerminal = controller.snapshot().aggregate?.terminalOutcome;
        const reasonCode =
          runtimeV2CheckpointWriteFailureReason(terminalWriteError) ||
          runtimeV2CheckpointWriteFailureReason(error);
        if (!reasonCode && !committedTerminal) throw error;
        return await settleExecuteCheckpointBoundary(recoveryInput, {
          reasonCode: reasonCode ?? "checkpoint_persist_failed",
          hasMutation,
        });
      }
      const terminal = controller.snapshot().aggregate?.terminalOutcome;
      if (terminal) {
        if (!verifyRuntimeV2TerminalProjectionPublished(input.get(), identity.run, terminal)) {
          return await settleExecuteCheckpointBoundary(recoveryInput, {
            reasonCode: "checkpoint_persist_failed",
            hasMutation,
          });
        }
        return createRuntimeV2RunnerSettlement(
          input.context,
          runtimeV2TerminalOutcomeToLegacy(
            terminal.resultKind,
            terminal.reason,
          ),
        );
      }
    }
    throw error;
  } finally {
    cancelActiveRuntimeV2CommandJobs(live, identity);
    for (const close of live.childProgress?.values() ?? []) close();
    cancellation.dispose();
    clearInterval(input.context.timerInterval as ReturnType<typeof setInterval>);
  }
}
