import { EFFECT_OUTCOME_UNKNOWN, mayHaveDispatched, needsEffectDispatch, repeatsUncertainEffect, uncertainEffects, UNCERTAIN_EFFECT_NOTICE } from "./effectDispatch";
import type { TurnAggregateV1 } from "./aggregate";
import type { PendingPermissionWait } from "./turnTiming";
import { isSameCanonicalRunIdentity } from "../turnRuntimeContract";
import { parseRuntimeV2FinalizationPayload, runtimeV2TerminalProjection } from "./terminal";
import { admissionDraft, observationDraft, type RuntimeV2Admission, type RuntimeV2Observation } from "./controllerEvents";
export type { RuntimeV2Admission } from "./controllerEvents";
import {
  RUNTIME_V2_EVENT_SCHEMA_VERSION,
  type RuntimeV2Command,
  type RuntimeV2Projection,
  type RuntimeV2ResultKind,
  type RuntimeV2RunIdentity,
  type RuntimeV2TerminalOutcome,
} from "./contracts";
import { concurrentReadPrefix, decideNextCommands, type RuntimeV2DecisionInput } from "./decision";
import { PREPARED_WORKSPACE_READ_TOOLS } from "./workspaceReadPolicy";
import type { RuntimeV2Event, RuntimeV2EventDraft } from "./events";
import { RuntimeV2GuidancePendingError, runtimeV2PendingGuidance } from "./guidance";
import { bindRuntimeV2Cleanup } from "./lifecycle";
import type { RuntimeV2Ports } from "./ports";
import {
  buildRuntimeV2CapsuleProjection,
  buildRuntimeV2FinalProjection,
  buildRuntimeV2MilestoneProjection,
  buildRuntimeV2TimelineProjection,
} from "./projection";
import { transition } from "./reducer";
import {
  applyRuntimeV2CommandFailure,
  decideRuntimeV2SemanticFailureRecovery,
  repeatsCommittedRuntimeV2SourceEvidence,
  repeatsRuntimeV2ProjectionInCurrentPhase,
  runtimeV2ProviderRetryState,
  shouldRecordRuntimeV2SoftSignal,
  waitForRuntimeV2ProviderDispatch,
} from "./controllerRecovery";
import { missingRequiredExecutionHandoff, runtimeV2SubagentHandoffApplicationDrafts } from "./subagentHandoff";
import { executeRuntimeV2SchedulerLifecycle, restoreRuntimeV2ProactiveSchedules } from "./schedulerLifecycle";
export interface RuntimeV2ControllerSnapshot {
  readonly aggregate: TurnAggregateV1 | null;
  readonly revision: number;
}
interface RuntimeV2ControllerOptions {
  readonly canceledPermissionWait?: PendingPermissionWait;
  readonly abortSignal?: AbortSignal;
  readonly isExternalCancellationPending?: () => boolean;
  readonly onUncertainEffect?: (command: RuntimeV2Command) => void;
  readonly language?: "zh" | "en";
  readonly logEvent?: (event: string, data: Record<string, unknown>) => void;
  readonly providerRetryDeadlineAt?: () => number | undefined;
}
type RuntimeV2SoftSignal = Extract<RuntimeV2Event, { readonly type: "soft_signal.observed" }>["signal"];
function asEvent<T extends RuntimeV2Event>(value: T): T { return value; }
/** Thin command runner around the pure reducer. It writes `command.scheduled`
 * before every side effect and accepts results only through the same event
 * ledger. Concrete UI/store/provider adapters live outside this class.
 */
export class RuntimeV2Controller {
  private aggregate: TurnAggregateV1 | null = null;
  private revision = 0;
  private readonly abortSignal: AbortSignal | null;
  constructor(private readonly ports: RuntimeV2Ports, initial?: RuntimeV2ControllerSnapshot, private readonly options?: RuntimeV2ControllerOptions) {
    this.aggregate = initial?.aggregate || null;
    this.revision = initial?.revision || 0;
    this.abortSignal = options?.abortSignal || null;
  }

  snapshot(): RuntimeV2ControllerSnapshot { return { aggregate: this.aggregate, revision: this.revision }; }

  private eventBase(): { readonly schemaVersion: typeof RUNTIME_V2_EVENT_SCHEMA_VERSION; readonly sequence: number; readonly eventId: string; readonly at: number } {
    return { schemaVersion: RUNTIME_V2_EVENT_SCHEMA_VERSION, sequence: this.aggregate?.nextSequence || 0, eventId: this.ports.clockId.nextId("runtime-v2-event"), at: this.ports.clockId.now() };
  }

  /** Controller-owned identity prevents a late callback publishing a stale
   * ledger position. */
  private rebasePortEvent(event: RuntimeV2EventDraft): RuntimeV2Event {
    return { ...event, ...this.eventBase() } as RuntimeV2Event;
  }

  private async apply(event: RuntimeV2Event): Promise<TurnAggregateV1> {
    const next = transition(this.aggregate, event);
    const checkpoint = await this.ports.checkpoint.append({ owner: next.turn, expectedRevision: this.revision, event });
    if (checkpoint.disposition === "conflict" || !checkpoint.checkpoint ||
        (event.type === "projection.published" && event.dispatchCommandKey && checkpoint.disposition !== "committed")) {
      throw new Error("Runtime v2 checkpoint ownership or revision conflict.");
    }
    // The durable append may include user guidance admitted during the request.
    this.aggregate = checkpoint.checkpoint.aggregate ?? next;
    this.revision = checkpoint.checkpoint.revision;
    if (checkpoint.disposition === "committed" && event.type === "subagent.handoff_applied") {
      this.options?.logEvent?.("runtime_v2_subagent_handoff_adopted", {
        turnId: event.run.turnId, runId: event.run.runId, jobId: event.jobId, evidenceCount: event.evidenceIds.length, source: event.source,
        ...(event.findingRefs ? { findingCount: event.findingRefs.length, findingRefs: event.findingRefs } : {}),
      });
    }
    return this.aggregate;
  }

  private requireAggregate(): TurnAggregateV1 {
    if (!this.aggregate) throw new Error("Runtime v2 Turn has not been admitted.");
    return this.aggregate;
  }

  async admit(input: RuntimeV2Admission): Promise<TurnAggregateV1> {
    if (this.aggregate) throw new Error("Runtime v2 Turn is already admitted.");
    await this.apply(this.rebasePortEvent(admissionDraft(input)));
    return this.startRun(
      input.run,
      input.initialPhase || (input.strategy === "plan" ? "planning" : "preparing"),
    );
  }
  /** Complete an admitted Turn's Run boundary after an interrupted admission.
   * This is the same primitive used by fresh admission; it grants no effect
   * authority and cannot create a second Run for an active aggregate. */
  async startRun(
    run: RuntimeV2RunIdentity,
    phase: NonNullable<RuntimeV2Admission["initialPhase"]> = "preparing",
  ): Promise<TurnAggregateV1> {
    if (this.requireAggregate().run) throw new Error("Runtime v2 Run is already started.");
    return this.apply(asEvent({
      ...this.eventBase(),
      type: "run.started",
      run,
      phase,
    }));
  }

  async commitPlanContinuationEvent(event: Extract<RuntimeV2EventDraft, { type: "work_plan.sealed" | "work_plan.approved" }>): Promise<void> {
    this.abortSignal?.throwIfAborted();
    await this.apply(this.rebasePortEvent(event));
  }
  async changePhase(
    phase: Exclude<TurnAggregateV1["phase"], "completed">,
    reason: string,
  ): Promise<TurnAggregateV1> {
    const state = this.requireAggregate();
    if (!state.run) throw new Error("Runtime v2 Run is not active.");
    const next = await this.apply(asEvent({
      ...this.eventBase(),
      type: "phase.changed",
      run: state.run.identity,
      phase,
      reason,
    }));
    await this.publishMilestoneIfEligible(next.events[next.events.length - 1]);
    return next;
  }

  /** Record pressure in the ledger without deciding a Turn outcome. */
  async recordSoftSignal(
    signal: RuntimeV2SoftSignal,
  ): Promise<TurnAggregateV1> {
    return this.applySoftSignal(signal);
  }

  private async applySoftSignal(
    signal: RuntimeV2SoftSignal,
  ): Promise<TurnAggregateV1> {
    const state = this.requireAggregate();
    if (!state.run) throw new Error("Runtime v2 Run is not active.");
    if (!shouldRecordRuntimeV2SoftSignal({
      aggregate: state,
      signal,
    })) return state;
    return this.apply(asEvent({
      ...this.eventBase(),
      type: "soft_signal.observed",
      run: state.run.identity,
      signal,
    }));
  }

  async pauseRun(blocker: import("./contracts").RuntimeV2ExecutionBlocker): Promise<TurnAggregateV1> {
    return this.apply(asEvent({ ...this.eventBase(), type: "run.paused", run: this.requireAggregate().run!.identity, blocker }));
  }

  async recordUserWait(commandKey: string, requestId: string, waiting: boolean): Promise<void> {
    await this.apply(asEvent({ ...this.eventBase(), type: waiting ? "run.wait_started" : "run.wait_ended", run: this.requireAggregate().run!.identity, commandKey, requestId }));
  }

  async resumeRun(requestId: string): Promise<TurnAggregateV1> {
    return this.apply(asEvent({ ...this.eventBase(), type: "run.resumed", run: this.requireAggregate().run!.identity, requestId }));
  }

  async recordObservation(input: RuntimeV2Observation): Promise<TurnAggregateV1> {
    const state = this.requireAggregate();
    if (!state.run) throw new Error("Runtime v2 Run is not active.");
    const next = await this.apply(this.rebasePortEvent(observationDraft(input, state.run.identity)));
    await this.publishMilestoneIfEligible(next.events[next.events.length - 1]);
    return next;
  }

  /**
   * Publish supervisor-owned live guidance without scheduling a fake effect.
   * The text must already be public presentation data derived from structured
   * runtime state; it cannot affect any lifecycle decision.
   */
  async publishLiveStatus(
    markdown: string,
    dedupeKey: string,
  ): Promise<void> {
    await this.publishSupervisorProjection("capsule_live", "live_action", markdown, dedupeKey);
  }

  /** Durable, non-repeating Chat checkpoint for supervisor runtimes. */
  async publishMilestoneStatus(
    markdown: string,
    dedupeKey: string,
  ): Promise<void> {
    await this.publishSupervisorProjection("chat_milestone", "milestone", markdown, dedupeKey);
  }

  private async publishSupervisorProjection(
    audience: Extract<RuntimeV2Projection["audience"], "capsule_live" | "chat_milestone">,
    kind: Extract<RuntimeV2Projection["kind"], "live_action" | "milestone">,
    markdown: string,
    dedupeKey: string,
  ): Promise<void> {
    const state = this.requireAggregate();
    const content = String(markdown || "").trim().slice(0, 24_000);
    const key = String(dedupeKey || "").trim().slice(0, 2_000);
    if (!content || !key) return;
    await this.publish({
      id: this.ports.clockId.nextId(
        audience === "capsule_live" ? "capsule" : "milestone",
      ),
      audience,
      markdown: content,
      kind,
      dedupeKey: `${state.turn.turnId}:supervisor:${key}`,
    });
  }

  async invalidateWorkPlan(reason: string): Promise<TurnAggregateV1> {
    const state = this.requireAggregate();
    if (!state.run || !state.workPlan) {
      throw new Error("Runtime v2 has no active WorkPlan to invalidate.");
    }
    const next = await this.apply(asEvent({
      ...this.eventBase(),
      type: "work_plan.invalidated",
      run: state.run.identity,
      workPlan: { ...state.workPlan, status: "invalidated" },
      reason: String(reason || "work_plan_source_version_changed").trim().slice(0, 2_000),
    }));
    await this.publishMilestoneIfEligible(next.events[next.events.length - 1]);
    return next;
  }

  async schedule(command: RuntimeV2Command): Promise<TurnAggregateV1> {
    const state = this.requireAggregate();
    if (!state.run) throw new Error("Runtime v2 Run is not active.");
    const scheduledEvent = asEvent({
      ...this.eventBase(),
      type: "command.scheduled",
      ...(needsEffectDispatch(command) ? { requiresDispatchCommit: true as const } : {}),
      run: state.run.identity,
      command,
    });
    await this.apply(scheduledEvent);
    const modelRequest = command.kind === "request_model" ? { turnId: command.run.turnId, runId: command.run.runId, commandKey: command.idempotencyKey } : null;
    if (modelRequest) this.options?.logEvent?.("runtime_v2_model_schedule_committed", modelRequest);
    const projectionStart = modelRequest && this.options?.logEvent ? this.ports.clockId.now() : null;
    await this.recordAppliedSubagentHandoffs(scheduledEvent);
    await this.projectCapsule();
    if (!modelRequest && !needsEffectDispatch(command)) {
      await this.publish(buildRuntimeV2TimelineProjection(this.requireAggregate(), command, this.ports.clockId.nextId("timeline")));
    }
    if (projectionStart !== null) this.options?.logEvent?.("runtime_v2_model_schedule_projection_returned", {
      ...modelRequest, elapsedMs: this.ports.clockId.now() - projectionStart,
    });
    return this.requireAggregate();
  }

  private async recordAppliedSubagentHandoffs(
    sourceEvent: RuntimeV2Event,
  ): Promise<void> {
    const state = this.requireAggregate();
    for (const draft of runtimeV2SubagentHandoffApplicationDrafts({ state, sourceEvent })) {
      await this.apply(asEvent({ ...this.eventBase(), ...draft }));
    }
  }

  async driveOnce(input: RuntimeV2DecisionInput = {}): Promise<boolean> {
    if (this.abortSignal?.aborted) {
      if (this.options?.isExternalCancellationPending?.()) throw new Error("RUNTIME_V2_EXTERNAL_CANCELLATION_PENDING");
      if (this.aggregate?.run && !this.aggregate.terminalOutcome) {
        await this.finishTerminal("canceled", "用户已停止本轮执行；已保留此前已提交的证据和修改。");
      }
      return false;
    }
    const state = this.requireAggregate();
    const next = decideNextCommands(state, input)[0];
    if (!next) return false;
    const reads: RuntimeV2Command[] = [];
    if (next.kind === "execute_tool" && this.ports.tool?.canOverlapRead) {
      for (const command of concurrentReadPrefix(state, input, next)) {
        if (needsEffectDispatch(command) || repeatsUncertainEffect(state, command)) break;
        try {
          if (!await this.ports.tool.canOverlapRead(command)) break;
        } catch {
          // Preflight is only an optimization. The ordinary gate must handle
          // this call in isolation, with its own durable failure or approval.
          break;
        }
        reads.push(command);
      }
    }
    const retry = next.kind === "request_model" ? runtimeV2ProviderRetryState(state) : null;
    if (retry) {
      const readiness = await waitForRuntimeV2ProviderDispatch({ aggregate: state, command: next, retry,
        now: this.ports.clockId.now(), deadlineAt: this.options?.providerRetryDeadlineAt?.(),
        signal: this.abortSignal ?? undefined, logEvent: this.options?.logEvent });
      if (readiness === "aborted" || this.abortSignal?.aborted) return this.driveOnce(input);
      if (readiness === "deadline") return true;
    }
    try {
      await this.schedule(next);
    } catch (error) {
      if (error instanceof RuntimeV2GuidancePendingError) {
        const latest = await this.ports.checkpoint.load({ owner: state.turn });
        if (!latest || latest.revision <= this.revision || !runtimeV2PendingGuidance(latest.aggregate)) throw error;
        this.aggregate = latest.aggregate;
        this.revision = latest.revision;
        return this.driveOnce(input);
      }
      // Recovery owns only commands that crossed the durable scheduling
      // boundary. A rejected transition/CAS is an infrastructure failure;
      // treating it as a provider failure can retry an uncommitted identity
      // forever without advancing the ledger.
      if (!this.aggregate?.scheduledCommands.some(
        (command) => command.idempotencyKey === next.idempotencyKey,
      )) {
        throw error;
      }
      // A later scheduling projection/handoff failure must not strand the
      // already durable command.
      await this.handleCommandFailure(next, error);
      return true;
    }
    if (reads.length < 2) await this.execute(next);
    else await this.executeReadBatch(reads);
    return true;
  }

  private async executeReadBatch(commands: readonly RuntimeV2Command[]): Promise<void> {
    // The first command is already durable. No native work is started until
    // each additional command has its own checkpoint and timeline identity.
    const signal = this.abortSignal ?? new AbortController().signal;
    const scheduled = [commands[0]];
    for (const command of commands.slice(1)) {
      if (signal.aborted || runtimeV2PendingGuidance(this.requireAggregate())) break;
      await this.schedule(command);
      scheduled.push(command);
    }
    let previous: Promise<void> | undefined;
    const results = await Promise.allSettled(scheduled.map(command => {
      const earlierRead = previous;
      const pending = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return this.ports.tool.execute({ run: command.run, command, signal, earlierRead });
      });
      previous = pending.then(() => {}, () => {});
      return pending;
    }));
    for (const [index, command] of scheduled.entries()) {
      if (this.requireAggregate().terminalOutcome) break;
      await this.execute(command, results[index]);
    }
    this.options?.logEvent?.("runtime_v2_parallel_reads_completed", {
      turnId: commands[0].run.turnId, runId: commands[0].run.runId,
      count: scheduled.length, aborted: signal.aborted,
      failedCount: results.filter(r => r.status === "rejected" ||
        (r.value.type === "tool.completed" && r.value.status !== "succeeded")).length,
    });
  }

  private async execute(command: RuntimeV2Command, read?: PromiseSettledResult<RuntimeV2EventDraft>): Promise<void> {
    let cleanupProviderPresentation: (() => void) | undefined;
    try {
      const signal = this.abortSignal || new AbortController().signal;
      signal.throwIfAborted();
      if (repeatsUncertainEffect(this.requireAggregate(), command)) {
        const common = {
          run: command.run, idempotencyKey: command.idempotencyKey, evidence: [],
          failureReasonCode: "effect_replay_blocked", modelContent: UNCERTAIN_EFFECT_NOTICE,
          presentation: { toolName: String(command.payload.toolName), target: String(command.payload.target ?? ""), message: UNCERTAIN_EFFECT_NOTICE },
        };
        const event = this.rebasePortEvent(command.kind === "execute_validation"
          ? { ...common, type: "validation.completed", passed: false, failureKind: "not_executed" }
          : { ...common, type: "tool.completed", status: "blocked", failureKind: "not_authorized" });
        await this.apply(event);
        this.options?.onUncertainEffect?.(command);
        return;
      }
      if (needsEffectDispatch(command)) {
        // Persist the explicit handoff before entering the tool port. Use the
        // timeline's existing transaction, independent of rendering success.
        const projection = buildRuntimeV2TimelineProjection(this.requireAggregate(), command, this.ports.clockId.nextId("timeline"));
        await this.publish(projection, command.idempotencyKey);
        signal.throwIfAborted();
      }
      switch (command.kind) {
      case "request_model": {
        const result = await this.ports.provider.request({
          run: command.run,
          command,
          signal,
          deferPresentationCleanup(cleanup) {
            cleanupProviderPresentation?.();
            cleanupProviderPresentation = bindRuntimeV2Cleanup(signal, cleanup);
          },
        });
        const providerEvent = asEvent({
          ...this.eventBase(),
          type: "provider.responded",
          run: command.run,
          idempotencyKey: command.idempotencyKey,
          result,
        });
        const applied = await this.apply(providerEvent);
        await this.publishMilestoneIfEligible(
          applied.events[applied.events.length - 1],
        );
        await this.recordAppliedSubagentHandoffs(providerEvent);
        const responseMode = String(command.payload.mode || "").trim();
        if (
          result.toolCalls.length === 0 &&
          responseMode !== "conclude" &&
          responseMode !== "chat" &&
          responseMode !== "analyze"
        ) {
          await this.applySoftSignal(
            !String(result.visibleText || "").trim() ||
                result.diagnostics.length > 0
              ? "empty_response"
              : "no_tool_call",
          );
        }
        await this.projectCapsule();
        return;
      }
      case "execute_tool": {
        if (read?.status === "rejected") throw read.reason;
        const event = read ? read.value : await this.ports.tool.execute({ run: command.run, command, signal });
        const rebased = this.rebasePortEvent(event);
        const repeatedSourceEvidence =
          (
            rebased.type === "tool.completed" &&
            rebased.receiptOrigin === "replayed"
          ) ||
          repeatsCommittedRuntimeV2SourceEvidence({
            aggregate: this.requireAggregate(),
            event: rebased,
            command,
          });
        await this.apply(rebased);
        if (
          repeatedSourceEvidence
        ) {
          await this.applySoftSignal("repeat");
        }
        await this.recordSemanticFailureIfNeeded(command, rebased);
        await this.projectCapsule();
        return;
      }
      case "execute_validation": {
        const event = await this.ports.tool.execute({ run: command.run, command, signal });
        const rebased = this.rebasePortEvent(event);
        await this.apply(rebased);
        await this.recordSemanticFailureIfNeeded(command, rebased);
        await this.projectCapsule();
        return;
      }
      case "collect_observation":
      case "schedule_subagents":
      case "join_subagents": {
        let events: readonly RuntimeV2EventDraft[];
        if (command.kind === "collect_observation") {
          const observed = await this.ports.tool.execute({
            run: command.run,
            command,
            signal,
          });
          events = [{
            type: "command.completed",
            run: command.run,
            idempotencyKey: command.idempotencyKey,
            status: "succeeded",
          }, ...(observed.type === "command.completed" ? [] : [observed])];
        } else {
          events = await executeRuntimeV2SchedulerLifecycle({
            command,
            signal,
            scheduler: this.ports.scheduler,
            getScheduledSubagents: () => this.requireAggregate().subagents,
            commitPrepared: async (prepared) => {
              const applied = await this.apply(
                this.rebasePortEvent(prepared),
              );
              await this.publishMilestoneIfEligible(
                applied.events[applied.events.length - 1],
              );
            },
          });
        }
        for (const emitted of events) {
          const applied = await this.apply(this.rebasePortEvent(emitted));
          await this.publishMilestoneIfEligible(
            applied.events[applied.events.length - 1],
          );
        }
        await this.projectCapsule();
        return;
      }
      case "publish_projection":
        throw new Error("Projection commands are published through RuntimeV2Controller.publish.");
      case "finalize_turn": {
        const { resultKind, reason, finalMarkdown } = parseRuntimeV2FinalizationPayload(command.payload);
        await this.complete(command, resultKind, reason, finalMarkdown);
        return;
      }
      }
    } catch (error) {
      if (this.abortSignal?.aborted) {
        if (this.options?.isExternalCancellationPending?.()) throw new Error("RUNTIME_V2_EXTERNAL_CANCELLATION_PENDING");
        await this.settleScheduledCommand(command, "canceled");
        if (!this.requireAggregate().terminalOutcome) {
          await this.finishTerminal("canceled", "用户已停止本轮执行；已保留此前已提交的证据和修改。");
        }
        return;
      }
      const latest = this.requireAggregate();
      if (latest.scheduledCommands.some(item => item.idempotencyKey === command.idempotencyKey) &&
          mayHaveDispatched(latest, command)) {
        // The adapter never supplied a durable receipt. In particular, do
        // not feed a failed result-save back to the generic action retry.
        await this.recordUncertainEffect(command);
        return;
      }
      await this.handleCommandFailure(command, error);
    } finally {
      cleanupProviderPresentation?.();
    }
  }

  /** Resume a durable command or the unfinished suffix of a local read batch.
   * Restore sequentially, rechecking current authority for every remaining read. */
  async resumeScheduled(): Promise<boolean> {
    if (this.abortSignal?.aborted && this.options?.isExternalCancellationPending?.()) {
      throw new Error("RUNTIME_V2_EXTERNAL_CANCELLATION_PENDING");
    }
    const state = this.requireAggregate();
    const command = state.scheduledCommands[0];
    if (!command || state.terminalOutcome || state.run?.status !== "running") return false;
    if (this.abortSignal?.aborted || state.events.some(event => event.type === "run.aborted")) {
      await this.finishTerminal("canceled", "用户已停止本轮执行。");
      return false;
    }
    // A saved result removes its command from scheduledCommands during
    // replay. A remaining effect has no receipt to reuse or claim as proof.
    if (mayHaveDispatched(state, command)) {
      await this.recordUncertainEffect(command);
      return true;
    }
    await this.execute(command);
    if (command.kind === "execute_tool" && PREPARED_WORKSPACE_READ_TOOLS.has(String(command.payload.toolName))) {
      for (const remaining of state.scheduledCommands.slice(1)) {
        if (remaining.kind !== "execute_tool" || !PREPARED_WORKSPACE_READ_TOOLS.has(String(remaining.payload.toolName)) ||
            needsEffectDispatch(remaining) || this.requireAggregate().terminalOutcome) break;
        await this.execute(remaining);
      }
    }
    return true;
  }

  private async recordUncertainEffect(command: RuntimeV2Command) {
    await this.settleScheduledCommand(command, "failed", EFFECT_OUTCOME_UNKNOWN);
    this.options?.onUncertainEffect?.(command);
    this.options?.logEvent?.("runtime_v2_effect_outcome_unknown", {
      turnId: command.run.turnId, runId: command.run.runId,
      commandKey: command.idempotencyKey, toolName: command.payload.toolName,
    });
  }

  async restoreProactiveSubagents(): Promise<void> {
    await restoreRuntimeV2ProactiveSchedules({ state: this.requireAggregate(), scheduler: this.ports.scheduler,
      signal: this.abortSignal || new AbortController().signal, commit: event => this.apply(this.rebasePortEvent(event)) });
  }

  /** v3 migration fence: discard an unresumable scheduled effect without
   * executing it. The caller must then drive an explicit truthful terminal
   * result; this method never manufactures new mutation authority. */
  async discardScheduledForMigration(): Promise<void> {
    const state = this.requireAggregate();
    for (const command of [...state.scheduledCommands]) {
      if (mayHaveDispatched(state, command)) await this.recordUncertainEffect(command);
      else await this.settleScheduledCommand(command, "failed");
    }
  }

  /** An unmodified legacy Execute may continue after its scheduled effect is
   * discarded. Re-enter observation so the provider sees current source
   * evidence before the next mutation. */
  async reobserveAfterLegacyMigration(): Promise<void> {
    await this.discardScheduledForMigration();
    let state = this.requireAggregate();
    if (state.phase === "observing") return;
    if (
      state.phase === "validating" ||
      state.phase === "planning" ||
      state.phase === "reviewing"
    ) {
      await this.changePhase(
        "acting",
        "Legacy migration discarded an unresumable scheduled effect.",
      );
      state = this.requireAggregate();
    }
    if (state.phase === "preparing" || state.phase === "acting") {
      await this.changePhase(
        "observing",
        "Legacy migration requires fresh source observation.",
      );
      return;
    }
    if (state.phase !== "observing") {
      throw new Error(
        `RUNTIME_V2_V3_MIGRATION_PHASE_UNRECOVERABLE:${state.phase}`,
      );
    }
  }

  private async settleScheduledCommand(
    command: RuntimeV2Command,
    status: "succeeded" | "failed" | "canceled",
    failureReasonCode?: string,
    providerRetryDelay?: number,
  ): Promise<void> {
    const state = this.requireAggregate();
    if (!state.run || !state.scheduledCommands.some((item) => item.idempotencyKey === command.idempotencyKey)) return;
    const eventBase = this.eventBase();
    const wait = this.options?.canceledPermissionWait;
    await this.apply(asEvent({
      ...eventBase,
      type: "command.completed",
      run: state.run.identity,
      idempotencyKey: command.idempotencyKey,
      status,
      ...(status === "canceled" && command.payload.toolName === "run_command" &&
        wait?.commandKey === command.idempotencyKey && isSameCanonicalRunIdentity(wait.run, command.run)
        ? { systemPermissionWaitMs: wait.pausedMs } : {}),
      ...(failureReasonCode ? { failureReasonCode } : {}),
      ...(providerRetryDelay !== undefined ? {
        providerRetryAt: eventBase.at + Math.min(providerRetryDelay, Number.MAX_SAFE_INTEGER - eventBase.at),
      } : {}),
    }));
  }

  private async handleCommandFailure(command: RuntimeV2Command, error: unknown): Promise<void> {
    await applyRuntimeV2CommandFailure({
      command,
      error,
      state: () => this.requireAggregate(),
      settle: (status, code, delay) => this.settleScheduledCommand(command, status, code, delay),
      commit: (event) => this.apply(this.rebasePortEvent(event)),
      signal: (signal) => this.applySoftSignal(signal),
      publish: () => this.projectCapsule(),
    });
  }

  /** A backend can return a well-formed structural failure without throwing.
   * It records a retry guard just like a rejected promise. Once the same side
   * effect reaches its guard, only that duplicate is rejected and the Turn
   * remains active. An unmet acceptance condition is ordinary loop evidence. */
  private async recordSemanticFailureIfNeeded(
    command: RuntimeV2Command,
    event: RuntimeV2Event,
  ): Promise<void> {
    const state = this.requireAggregate();
    if (!state.run || state.terminalOutcome) return;
    const decision = decideRuntimeV2SemanticFailureRecovery({
      aggregate: state,
      command,
      event,
    });
    if (!decision) return;
    if (decision.kind === "record") {
      await this.apply(asEvent({
        ...this.eventBase(),
        type: "recovery.recorded",
        run: state.run.identity,
        scope: decision.scope,
        fingerprint: decision.fingerprint,
      }));
      return;
    }
    await this.applySoftSignal("repeated_action");
  }

  // Like Plan, render transient status from the committed command or receipt.
  // Timeline entries, public commentary and terminal projections stay durable.
  private async projectCapsule(): Promise<void> {
    const state = this.requireAggregate();
    const event = state.events[state.events.length - 1];
    if (!state.run || !event || state.terminalOutcome) return;
    await this.publishToStore(buildRuntimeV2CapsuleProjection(state, this.ports.clockId.nextId("capsule")), event);
  }

  private async publish(projection: RuntimeV2Projection, dispatchCommandKey?: string): Promise<void> {
    const state = this.requireAggregate();
    if (dispatchCommandKey !== undefined && !dispatchCommandKey) throw new Error("Missing effect dispatch key.");
    if (!state.run) throw new Error("Runtime v2 Run is not active.");
    if (!dispatchCommandKey && repeatsRuntimeV2ProjectionInCurrentPhase({ aggregate: state, projection })) return;
    const event = asEvent({
      ...this.eventBase(),
      type: "projection.published",
      ...(dispatchCommandKey ? { dispatchCommandKey } : {}),
      run: state.run.identity,
      audience: projection.audience,
      projectionId: projection.id,
      projection,
    });
    await this.apply(event);
    await this.publishToStore(projection, event);
  }

  private async publishToStore(projection: RuntimeV2Projection, event: RuntimeV2Event): Promise<void> {
    try {
      await this.ports.projection.publish({
        aggregate: this.requireAggregate(),
        audience: projection.audience,
        projection,
        event,
      });
    } catch {
      // Presentation failure cannot retry a committed command.
    }
  }

  private async publishMilestoneIfEligible(event: RuntimeV2Event): Promise<void> {
    const state = this.requireAggregate();
    const projection = buildRuntimeV2MilestoneProjection(state, event, this.ports.clockId.nextId("milestone"));
    if (projection) await this.publish(projection);
  }

  private async complete(
    command: RuntimeV2Command,
    resultKind: RuntimeV2ResultKind,
    reason: string,
    finalMarkdown?: string,
  ): Promise<void> {
    await this.settleScheduledCommand(command, "succeeded");
    await this.finishTerminal(resultKind, reason, finalMarkdown);
  }

  async finishTerminal(
    resultKind: RuntimeV2ResultKind,
    reason: string,
    finalMarkdown?: string,
  ): Promise<void> {
    const state = this.requireAggregate();
    if (state.terminalOutcome) { await this.resumeTerminalProjection(); return; }
    const run = state.run;
    if (!run) throw new Error("Runtime v2 Run is not active.");
    for (const command of [...state.scheduledCommands]) {
      await this.settleScheduledCommand(
        command,
        resultKind === "canceled" ? "canceled" : "failed",
      );
    }
    if (
      resultKind === "canceled" &&
      !this.requireAggregate().events.some((event) => event.type === "run.aborted")
    ) {
      await this.apply(asEvent({
        ...this.eventBase(),
        type: "run.aborted",
        run: run.identity,
        reason,
      }));
    }
    if (this.requireAggregate().phase !== "finalizing") {
      await this.apply(asEvent({
        ...this.eventBase(),
        type: "phase.changed",
        run: run.identity,
        phase: "finalizing",
        reason: "terminal_outcome_preparation",
      }));
    }
    const latest = this.requireAggregate();
    if (resultKind === "success" && missingRequiredExecutionHandoff(latest)) {
      resultKind = "partial";
      reason = this.options?.language === "en"
        ? "The parent finished its work, but the requested subagent report was not delivered."
        : "主任务已完成，但本轮未收到用户明确要求的子智能体报告。";
      finalMarkdown = finalMarkdown ? `> ${reason}\n\n${finalMarkdown}` : reason;
    }
    const uncertain = uncertainEffects(latest);
    if ((resultKind === "success" || resultKind === "partial") && uncertain.length) {
      resultKind = latest.evidence.some(item => item.kind === "mutation") ? "partial" : "blocked";
      const tools = [...new Set(uncertain.map(item => String(item.payload.toolName)))].slice(0, 8).join(", ");
      reason = this.options?.language === "en"
        ? "An interrupted operation has no saved result (" + tools + "). I did not repeat it. Check the outcome before retrying."
        : "中断时有操作未保存结果（" + tools + "），可能已经执行。已避免重复操作，请先核对实际结果。";
      finalMarkdown = reason;
    }
    const finalProjection = buildRuntimeV2FinalProjection(
      latest,
      this.ports.clockId.nextId("final"),
      resultKind,
      reason,
      finalMarkdown,
    );
    const outcome: RuntimeV2TerminalOutcome = {
      resultKind,
      reason,
      completedAt: this.ports.clockId.now(),
      finalProjectionId: finalProjection.id,
    };
    await this.apply(asEvent({
      ...this.eventBase(),
      type: "run.completed",
      run: run.identity,
      outcome,
      finalProjection,
    }));
    await this.resumeTerminalProjection();
  }

  /** Finish the durable terminal transaction after any interruption boundary.
   * Replaying an existing projection does not append another final event. */
  async resumeTerminalProjection(): Promise<boolean> {
    const state = this.requireAggregate();
    const run = state.run;
    const outcome = state.terminalOutcome;
    if (!run) return false;
    if (!outcome) {
      if (state.phase !== "finalizing") return false;
      const pending = [...state.events].reverse().find((event) => event.type === "command.scheduled" && event.command.kind === "finalize_turn");
      if (pending?.type !== "command.scheduled") return false;
      await this.finishTerminal(pending.command.payload.resultKind as RuntimeV2ResultKind,
        String(pending.command.payload.resultReason || ""), String(pending.command.payload.finalMarkdown || ""));
      return true;
    }
    const published = state.events.find((event) => event.type === "projection.published" && event.projectionId === outcome.finalProjectionId);
    const finalProjection = runtimeV2TerminalProjection(state)!;
    if (published?.type === "projection.published") {
      await this.ports.projection.publish({ aggregate: state, audience: finalProjection.audience, projection: finalProjection, event: published });
    } else await this.publish(finalProjection);
    if (state.events.some((event) => event.type === "turn.completed")) return true;
    await this.apply(asEvent({
      ...this.eventBase(),
      type: "turn.completed",
      turn: this.requireAggregate().turn,
      runId: run.identity.runId,
      outcome,
    }));
    return true;
  }
}
