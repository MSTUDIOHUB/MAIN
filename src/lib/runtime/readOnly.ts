import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2ResultKind, RuntimeV2RunIdentity, RuntimeV2TurnIdentity } from "./contracts";
import { RuntimeV2Controller, type RuntimeV2ControllerSnapshot } from "./controller";
import type { RuntimeV2DecisionInput } from "./decision";
import type { RuntimeV2Ports } from "./ports";
import type { NetworkReadPolicy } from "../networkRead";
import { deriveReadOnlyRecoveryWindow, latestReadOnlyAnswer } from "./readOnlyProgress";
import { RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS } from "./lifecycle";

export interface RuntimeV2ReadOnlyLoopInput {
  readonly workspaceInstructionContext?: string;
  readonly knowledgeContext?: import("../knowledgeReferences").KnowledgeContextPacket;
  readonly ports: RuntimeV2Ports;
  readonly turn: RuntimeV2TurnIdentity;
  readonly run: RuntimeV2RunIdentity;
  readonly objective: string;
  readonly subagentRequirement?: TurnAggregateV1["subagentRequirement"];
  readonly capabilityRestrictions?: readonly import("../turnCapabilities").TurnCapability[];
  readonly approvalRequiredCapabilities?: readonly import("../turnCapabilities").TurnCapability[];
  readonly signal: AbortSignal;
  readonly isExternalCancellationPending?: () => boolean;
  readonly logEvent?: (event: string, data: Record<string, unknown>) => void;
  readonly initial?: RuntimeV2ControllerSnapshot;
  readonly now: () => number;
  /** Explicit caller budget only; ordinary local-model Turns have no deadline. */
  readonly deadlineMs?: number;
  readonly allowSkillLoad?: boolean;
  readonly networkRead?: NetworkReadPolicy;
  readonly strategy?: "chat" | "analyze";
  readonly collectWorkspace?: boolean;
  readonly decisionInput?: (state: TurnAggregateV1) => RuntimeV2DecisionInput | Promise<RuntimeV2DecisionInput>;
  readonly blocked?: () => { reason: string; finalMarkdown: string } | null;
}
export interface RuntimeV2ReadOnlyLoopResult {
  readonly aggregate: TurnAggregateV1;
  readonly resultKind: RuntimeV2ResultKind;
  readonly reason: string;
}

/** Independent read-only strategies sharing the canonical controller. */
export async function runRuntimeV2ReadOnlyLoop(input: RuntimeV2ReadOnlyLoopInput): Promise<RuntimeV2ReadOnlyLoopResult> {
  let retryDeadlineAt: number | undefined;
  const controller = new RuntimeV2Controller(input.ports, input.initial, {
    abortSignal: input.signal,
    isExternalCancellationPending: input.isExternalCancellationPending,
    logEvent: input.logEvent,
    providerRetryDeadlineAt: () => retryDeadlineAt,
  });
  if (!input.initial) await controller.admit({
    turn: input.turn, run: input.run, strategy: input.strategy || "chat", objective: input.objective,
    subagentRequirement: input.subagentRequirement,
    capabilityRestrictions: input.capabilityRestrictions,
    approvalRequiredCapabilities: input.approvalRequiredCapabilities,
    networkRead: input.networkRead, knowledgeContext: input.knowledgeContext, workspaceInstructionContext: input.workspaceInstructionContext, constraints: ["read_only", "no_external_side_effects"],
    acceptanceCriteria: ["current_complete_answer_without_unexecuted_actions"], initialPhase: input.collectWorkspace ? "preparing" : "observing",
  });
  const startedAt = controller.snapshot().aggregate?.events.find((event) => event.type === "run.started")?.at ?? input.now();
  retryDeadlineAt = input.deadlineMs === undefined ? undefined : startedAt + input.deadlineMs;
  if (input.initial?.aggregate?.terminalOutcome || input.initial?.aggregate?.phase === "finalizing") await controller.resumeTerminalProjection();
  else if (input.initial?.aggregate?.strategy === "analyze" && !input.signal.aborted) await controller.restoreProactiveSubagents();
  while (true) {
    const state = controller.snapshot().aggregate;
    if (!state) throw new Error("RUNTIME_V2_READ_ONLY_AGGREGATE_MISSING");
    if (state.terminalOutcome) break;
    if (input.signal.aborted) {
      if (input.isExternalCancellationPending?.()) throw new Error("RUNTIME_V2_EXTERNAL_CANCELLATION_PENDING");
      await controller.driveOnce();
      continue;
    }
    const blocked = input.blocked?.();
    if (blocked) {
      await controller.driveOnce({ resultKind: "blocked", resultReason: blocked.reason, finalMarkdown: blocked.finalMarkdown });
      continue;
    }
    if (state.strategy === "chat" && state.pendingToolCalls.some((call) =>
      !(call.name === "load_skill" && input.allowSkillLoad) &&
      !(["web_search", "web_fetch"].includes(call.name) && input.networkRead?.enabled) &&
      !(["knowledge_search", "knowledge_get_excerpt"].includes(call.name) && input.knowledgeContext?.references.length))) {
      await controller.driveOnce({ resultKind: "error", resultReason: "Chat 收到了未授权的工具动作。" });
      continue;
    }
    if (state.scheduledCommands.length) { await controller.resumeScheduled(); continue; }
    if (state.recovery.exhausted) { await controller.driveOnce(); continue; }
    // Inspect a slow request's result BEFORE considering elapsed recovery time.
    const answer = latestReadOnlyAnswer(state, { allowPendingChildJoin: true });
    if (answer) {
      // The controller joins this Run's active children before finalization.
      // A new handoff invalidates this draft and requires parent synthesis.
      await controller.driveOnce({ resultKind: "success", resultReason: "已基于本轮对话与实际证据完成答复。", finalMarkdown: answer });
      continue;
    }
    const recovery = deriveReadOnlyRecoveryWindow(state);
    if (recovery && input.now() - recovery.startedAt >= RUNTIME_V2_PROVIDER_RECOVERY_STALL_MS) {
      input.logEvent?.("runtime_v2_provider_recovery_stall_reached", {
        turnId: state.turn.turnId, runId: state.run?.identity.runId, phase: state.phase,
        reason: recovery.pressure.reason, occurrence: recovery.pressure.occurrence,
        recoveryStartedAt: recovery.startedAt, startedSequence: recovery.startedSequence,
      });
      await controller.driveOnce({ resultKind: "error", resultReason: "连续无语义进展的恢复租约已耗尽，未生成可发布的回答。" });
      continue;
    }
    // A malformed conclusion is recoverable protocol evidence. The durable
    // stall lease bounds retries; an individual weak response is not terminal.
    if (retryDeadlineAt !== undefined && input.now() >= retryDeadlineAt) {
      await controller.driveOnce({ resultKind: "error", resultReason: "调用方指定的运行时限已到，未生成可发布的回答。" });
      continue;
    }
    if (state.phase === "preparing" && (state.strategy === "chat" || state.evidence.length)) {
      await controller.changePhase("observing", "已取得概览，继续读取缺失的证据或回答。");
      continue;
    }
    if (!await controller.driveOnce(await input.decisionInput?.(state))) {
      await controller.driveOnce({ resultKind: "error", resultReason: "没有可继续的只读动作或可发布的模型回答。" });
    }
  }
  const aggregate = controller.snapshot().aggregate!;
  const terminal = aggregate.terminalOutcome!;
  return { aggregate, resultKind: terminal.resultKind, reason: terminal.reason };
}
