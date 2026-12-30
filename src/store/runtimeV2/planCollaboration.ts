import {
  decideNextCommands,
  executeRuntimeV2SchedulerLifecycle,
  runtimeV2CollaborationPayload,
  runtimeV2SubagentStartHasRunway,
  restoreRuntimeV2ProactiveSchedules,
  type RuntimeV2Command,
  type RuntimeV2DecisionInput,
  type RuntimeV2NormalizedProviderResult,
  type RuntimeV2RunIdentity,
  type WorkPlanRuntimeEvidence,
} from "../../lib/runtime-v2";
import {
  runtimeV2InheritedSubagentAdvice,
  runtimeV2SubagentHandoffRequiresChildCitations,
} from "../../lib/runtime-v2/subagentHandoff";
import { runtimeV2ParentEvidenceLabel } from "../../lib/runtime-v2/subagentReport";
import { subagentDispatchCapacity } from "../../lib/runtime-v2/automaticSubagents";
import { resolveFreshSubagentCapacityPolicy } from "../../lib/subagents";
import { createRuntimeV2SchedulerPort } from "./executionSchedulerPort";
import { runtimeV2SubagentFindingLabel } from "./executionSubagentHandoff";
import { upsertRuntimeV2ContextAnchor } from "./executionProviderHistory";
import {
  createRuntimeV2LiveExecutionState,
  type RuntimeV2LiveExecutionState,
} from "./executionTypes";
import { PlanLedger } from "./planLedger";
import type { RuntimeV2PlanLog } from "./planEvidencePort";
import type { RuntimeV2PlanRunnerInput } from "./planRunnerTypes";
import { deriveProactiveCollaboration } from "./proactiveSubagents";
import { hasExecutablePlanChoice } from "./planQuestionTool";

type PlanToolCall =
  RuntimeV2NormalizedProviderResult["toolCalls"][number];

export interface RuntimeV2PlanCollaboration {
  readonly live: RuntimeV2LiveExecutionState;
  activeChildCount(): number;
  current(): Promise<{
    readonly decision: RuntimeV2DecisionInput;
    readonly payload: Readonly<Record<string, unknown>>;
  }>;
  executeProviderCall(
    call: PlanToolCall,
    decision: RuntimeV2DecisionInput,
  ): Promise<boolean>;
  restoreProactive(): Promise<void>;
  advanceProactive(): Promise<boolean>;
  joinForSubmission(): Promise<{ joined: boolean; resubmit: boolean }>;
  joinActive(reason: string, cancelUnusedProactive?: boolean): Promise<boolean>;
  abortAndDrain(reason: string): Promise<boolean>;
  syncChildEvidence(): void;
  abortChildren(reason: string): void;
}

function activeChildJobs(
  ledger: PlanLedger,
  run: RuntimeV2RunIdentity,
) {
  return (ledger.snapshot()?.subagents || []).filter((job) =>
    job.parentRunId === run.runId &&
    (job.status === "queued" || job.status === "running")
  );
}

export function createRuntimeV2PlanCollaboration(input: {
  readonly runner: RuntimeV2PlanRunnerInput;
  readonly ledger: PlanLedger;
  readonly run: RuntimeV2RunIdentity;
  readonly messages: RuntimeV2LiveExecutionState["messages"];
  readonly evidence: WorkPlanRuntimeEvidence[];
  readonly evidenceContents: Map<string, string>;
  readonly deadlineAt: number;
  readonly revisionTargetPaths?: readonly string[];
  readonly logStoreEvent: RuntimeV2PlanLog;
}): RuntimeV2PlanCollaboration {
  const collaborationDeadlineAt = input.deadlineAt;
  const live: RuntimeV2LiveExecutionState = {
    ...createRuntimeV2LiveExecutionState(),
    messages: input.messages,
  };
  const ports = {
    get: input.runner.get,
    set: input.runner.set,
    context: input.runner.context,
    live,
    nextId: (scope: string) => input.ledger.nextId(scope),
    now: Date.now,
    lifecycleDeadlineAt: collaborationDeadlineAt,
    get planningReview() {
      const aggregate = input.ledger.snapshot();
      return { revisionTargetPaths: input.revisionTargetPaths,
        planningHasExecutableChoice: !!aggregate && hasExecutablePlanChoice(aggregate) };
    },
    logStoreEvent: input.logStoreEvent,
  };
  const scheduler = createRuntimeV2SchedulerPort(ports);

  const syncChildEvidence = () => {
    const aggregate = input.ledger.snapshot();
    if (!aggregate) return;
    for (const event of aggregate.events) {
      if (
        event.type !== "subagent.completed" ||
        event.status !== "completed" ||
        !event.report
      ) continue;
      const job = aggregate.subagents.find((entry) => entry.id === event.jobId && entry.parentRunId === event.run.runId);
      if (!job) continue;
      const requiresCitations = runtimeV2SubagentHandoffRequiresChildCitations(job);
      const delivery = aggregate.events.find(item => item.type === "subagent.handoff_delivered" &&
        item.sequence > event.sequence && item.run.runId === event.run.runId && item.jobId === event.jobId);
      const handoff = delivery?.type === "subagent.handoff_delivered" ? delivery : undefined;
      const deliveredIds = new Set(handoff?.evidenceIds);
      // Parent-only findings remain advice. They cannot establish child facts,
      // satisfy an evidence requirement or acquire a child citation prefix.
      const advice = requiresCitations && handoff
        ? runtimeV2InheritedSubagentAdvice(aggregate, job, event) : [];
      if (requiresCitations && !deliveredIds.size && !advice.length) continue;
      const evidence = requiresCitations ? event.evidence.filter(item => deliveredIds.has(item.id)) : event.evidence;
      const evidenceIds = [...new Set(
        evidence.map(item => item.id),
      )];
      const citedStatements = new Map<string, string[]>();
      const findingContext: string[] = [];
      for (const [index, finding] of event.report.findings.entries()) {
        const ids = requiresCitations ? finding.evidenceIds.filter(id => deliveredIds.has(id)) : finding.evidenceIds;
        if (!ids.length) continue;
        const label = runtimeV2SubagentFindingLabel(handoff?.citationPrefix, index, ids, deliveredIds);
        findingContext.push(`Finding: ${label}${finding.statement} (evidence: ${ids.join(", ")})`);
        for (const evidenceId of ids) {
          const statements = citedStatements.get(evidenceId) || [];
          statements.push(finding.statement);
          citedStatements.set(evidenceId, statements);
        }
      }
      upsertRuntimeV2ContextAnchor(live, {
        key: `child:${event.jobId}`,
        content: [
          `Scope: ${job.scopeKey} (${job.allowedPaths.join(", ")})`,
          "Status: completed",
          `Evidence ids: ${evidenceIds.join(", ") || "none"}`,
          ...(requiresCitations ? [] : [`Report: ${event.report.summary}`]),
          ...findingContext,
          ...advice.map(item => `Advice from parent evidence (${item.evidenceIds.map(runtimeV2ParentEvidenceLabel).join(", ")}): ${item.statement}`),
          "Use full evidence IDs in changes[].basis. Short finding references are for prose only.",
        ].filter(Boolean).join("\n"),
      });
      for (const item of evidence) {
        const statements = citedStatements.get(item.id);
        if (!statements?.length) continue;
        if (!input.evidence.some((entry) => entry.id === item.id)) {
          input.evidence.push({
            id: item.id,
            target: item.target,
            // A child observation is bounded advisory evidence. Only the
            // parent Plan reader may establish source-version authority for
            // modify/delete targets.
            version: null,
            statement: [...new Set(statements)].join(" "),
          });
        }
        if (!input.evidenceContents.has(item.id)) {
          input.evidenceContents.set(item.id, [
            ...(requiresCitations ? [] : [`Child report: ${event.report.summary}`]),
            ...[...new Set(statements)].map((statement) =>
              `Finding: ${statement}`
            ),
          ].join("\n"));
        }
      }
    }
  };

  const executeSchedulerCommand = async (
    command: RuntimeV2Command,
    alreadyScheduled = false,
  ): Promise<boolean> => {
    if (!alreadyScheduled) await input.ledger.scheduleCommand(command);
    try {
      const events = await executeRuntimeV2SchedulerLifecycle({
        command,
        scheduler,
        signal: input.runner.context.abortCtrl.signal,
        getScheduledSubagents: () =>
          input.ledger.snapshot()?.subagents || [],
        commitPrepared: async (event) => {
          await input.ledger.appendProgress(event);
        },
      });
      for (const event of events) {
        if (event.type === "command.completed") {
          await input.ledger.settleCommand(event);
        } else {
          await input.ledger.appendProgress(event);
        }
      }
      syncChildEvidence();
      return true;
    } catch (error) {
      if (input.ledger.snapshot()?.scheduledCommands.some((scheduled) =>
        scheduled.idempotencyKey === command.idempotencyKey
      )) {
        const rawCode = !input.runner.context.abortCtrl.signal.aborted && error && typeof error === "object" && "failureReasonCode" in error
          ? (error as { failureReasonCode?: unknown }).failureReasonCode
          : undefined;
        const failureReasonCode = typeof rawCode === "string" && rawCode.trim() ? rawCode.trim() : undefined;
        await input.ledger.settleCommand({
          type: "command.completed",
          run: command.run,
          idempotencyKey: command.idempotencyKey,
          status: input.runner.context.abortCtrl.signal.aborted
            ? "canceled"
            : "failed",
          ...(failureReasonCode ? { failureReasonCode } : {}),
        });
      }
      if (!command.payload.proactiveKey && !command.payload.optionalDelegationRejected) await input.ledger.recordSoftSignal(input.run, "repeated_action");
      input.logStoreEvent("runtime_v2_plan_collaboration_failed", {
        turnId: input.run.turnId,
        runId: input.run.runId,
        commandKind: command.kind,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };

  const collaboration: RuntimeV2PlanCollaboration = {
    live,
    activeChildCount: () => activeChildJobs(input.ledger, input.run).length,
    async current() {
      const aggregate = input.ledger.snapshot()!;
      const preference =
        input.runner.context.turnInputContextSignals?.subagentPreference ||
        "unspecified";
      const requirement =
        aggregate.subagentRequirement ??
        input.runner.context.turnInputContextSignals?.subagentRequirement ??
        "optional";
      const effectivePreference = requirement === "required" ? "allowed" : preference;
      const collaborationAllowed = effectivePreference === "allowed" || effectivePreference === "preferred";
      const subagentPolicy = collaborationAllowed
        ? await resolveFreshSubagentCapacityPolicy(input.runner.get().config)
        : {
            maxActiveRequests: 0,
            subagentCapacityReason: undefined,
            modelRequestMode: "serialized" as const,
          };
      const capacity = subagentDispatchCapacity(subagentPolicy, effectivePreference, requirement);
      const settledJobIds = [...live.childTelemetry].filter(([, telemetry]) => telemetry.closedAt !== null).map(([id]) => id);
      const decision = {
        subagentPreference: effectivePreference,
        subagentCapacity: capacity,
        subagentCapacityReason: subagentPolicy.subagentCapacityReason,
        subagentRequestMode: subagentPolicy.modelRequestMode,
        proactiveCollaboration: deriveProactiveCollaboration({ state: aggregate, preference: effectivePreference,
          capacity, requestMode: subagentPolicy.modelRequestMode,
          baseline: input.runner.context.projectBaselineContext, workspace: input.runner.context.runWorkspace,
          language: input.runner.context.phaseLanguage, lifecycleDeadlineAt: collaborationDeadlineAt,
          ...ports.planningReview, now: ports.now() }),
        settledSubagentJobIds: settledJobIds,
        settledProactiveJobIds: settledJobIds,
      } as const;
      const requirementMet = aggregate.subagents.some((job) =>
        job.parentRunId === input.run.runId
      );
      const payload = runtimeV2CollaborationPayload(aggregate, decision);
      const spawnHasRunway = runtimeV2SubagentStartHasRunway({
        now: ports.now(),
        lifecycleDeadlineAt: collaborationDeadlineAt,
      });
      return {
        decision,
        payload: {
          ...payload,
          remainingSubagentCapacity: spawnHasRunway
            ? payload.remainingSubagentCapacity
            : 0,
          collaborationAllowed,
          collaborationRequired: requirement === "required",
          collaborationRequirementMet: requirementMet,
        },
      };
    },
    async executeProviderCall(call, decision) {
      const aggregate = input.ledger.snapshot();
      if (!aggregate) return false;
      const command = decideNextCommands(aggregate, decision)[0];
      if (
        !command ||
        (
          command.kind !== "schedule_subagents" &&
          command.kind !== "join_subagents"
        ) ||
        command.payload.toolCallId !== call.id
      ) {
        throw new Error(
          `RUNTIME_V2_PLAN_COLLABORATION_COMMAND_MISMATCH:${call.name}`,
        );
      }
      return executeSchedulerCommand(command);
    },
    async restoreProactive() {
      const aggregate = input.ledger.snapshot();
      if (aggregate?.run?.status !== "running" || input.runner.context.abortCtrl.signal.aborted) return;
      await restoreRuntimeV2ProactiveSchedules({ state: aggregate, scheduler, signal: input.runner.context.abortCtrl.signal,
        commit: event => input.ledger.appendProgress(event) });
      for (const command of aggregate.scheduledCommands) {
        if (command.kind === "schedule_subagents" && typeof command.payload.proactiveKey === "string") await executeSchedulerCommand(command, true);
      }
    },
    async advanceProactive() {
      const aggregate = input.ledger.snapshot();
      if (!aggregate || input.runner.context.abortCtrl.signal.aborted ||
          aggregate.pendingToolCalls.length || aggregate.scheduledCommands.length) return false;
      const command = decideNextCommands(aggregate, (await collaboration.current()).decision)[0];
      if (command?.kind !== "join_subagents" &&
          !(command?.kind === "schedule_subagents" && command.payload.automaticReviewKey)) return false;
      await executeSchedulerCommand(command);
      return true;
    },
    async joinForSubmission() {
      const jobs = activeChildJobs(input.ledger, input.run);
      if (!jobs.length) return { joined: true, resubmit: false };
      const joined = await collaboration.joinActive("plan_submission_requires_joined_children", true);
      return { joined, resubmit: !joined || jobs.some(job => !job.proactiveKey) };
    },
    async joinActive(reason, cancelUnusedProactive = true) {
      const jobs = activeChildJobs(input.ledger, input.run);
      if (jobs.length === 0) return true;
      const command = await input.ledger.schedule(
        input.run,
        "join_subagents",
        {
          mode: "read_only",
          jobIds: jobs.map((job) => job.id),
          finalJoin: true,
          cancelUnusedProactive,
          automaticJoinReason: String(reason || "plan_join_boundary")
            .slice(0, 256),
        },
      );
      // schedule() already crossed the durable boundary; execute the shared
      // lifecycle without scheduling the same command a second time.
      try {
        const events = await executeRuntimeV2SchedulerLifecycle({
          command,
          scheduler,
          signal: input.runner.context.abortCtrl.signal,
          getScheduledSubagents: () =>
            input.ledger.snapshot()?.subagents || [],
          commitPrepared: async (event) => {
            await input.ledger.appendProgress(event);
          },
        });
        for (const event of events) {
          if (event.type === "command.completed") {
            await input.ledger.settleCommand(event);
          } else {
            await input.ledger.appendProgress(event);
          }
        }
        syncChildEvidence();
        return true;
      } catch (error) {
        if (input.ledger.snapshot()?.scheduledCommands.some((scheduled) =>
          scheduled.idempotencyKey === command.idempotencyKey
        )) {
          await input.ledger.settleCommand({
            type: "command.completed",
            run: command.run,
            idempotencyKey: command.idempotencyKey,
            status: input.runner.context.abortCtrl.signal.aborted
              ? "canceled"
              : "failed",
          });
        }
        input.logStoreEvent("runtime_v2_plan_collaboration_join_failed", {
          turnId: input.run.turnId,
          runId: input.run.runId,
          jobIds: jobs.map((job) => job.id),
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    },
    async abortAndDrain(reason) {
      if (activeChildJobs(input.ledger, input.run).length === 0) return true;
      for (const controller of live.childAbortControllers.values()) {
        controller.abort(`runtime_v2_${reason}`);
      }
      const joined = await collaboration.joinActive(reason);
      return joined && activeChildJobs(input.ledger, input.run).length === 0;
    },
    syncChildEvidence,
    abortChildren(reason) {
      for (const close of live.childProgress?.values() ?? []) close();
      for (const controller of live.childAbortControllers.values()) {
        controller.abort(reason);
      }
    },
  };
  // Rehydrate completed child findings before the first recovered provider
  // request. The canonical ledger, not process-local transcript state, owns
  // this evidence across a cold restart.
  syncChildEvidence();
  return collaboration;
}
