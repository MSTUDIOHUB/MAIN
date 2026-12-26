import { logCollaboration } from "../../lib/sessionCollaborationLog";
import { hasOutstandingSessionWork } from "../../lib/sessionCollaboration";
import { buildDurableTurnContext } from "../../lib/durableTurnContext";
import {
  appendRuntimeEvent,
  withEventSchema,
  type MainThreadEvent,
} from "../../lib/turnEvents";
import type { TaskBlock } from "../../lib/taskTypes";
import { runtimeV2CompletedTurnElapsedSeconds } from "../../lib/runtime-v2/terminal";
import {
  buildRuntimeV2FinalProjection,
  isRuntimeV2FileVersion,
  isRuntimeV2FileVersionSourceReceipt,
  type RuntimeV2Projection,
  type RuntimeV2ProjectionAudience,
  type RuntimeV2ResultKind,
  type RuntimeV2RunIdentity,
  type TurnAggregateV1,
} from "../../lib/runtime-v2";
import { scheduledCommandsByKey } from "../../lib/runtime-v2/executionContract";
import {
  getHarnessActionRunId,
  persistHarnessRunMarkerIfOwned,
  readHarnessRunMarker,
  type HarnessRunMarker,
} from "../../lib/harnessCrashTelemetry";
import { PROVIDER_REQUEST_REJECTED } from "../../lib/providerRequestFailure";
import {
  RUNTIME_CONTEXT_BUDGET_EXCEEDED,
  RUNTIME_MEMORY_BUDGET_INSUFFICIENT,
} from "../../lib/runtimeContextBudgetError";
import { displaySkillMentions } from "../../lib/skillMentions";

/** Mirror only an accepted canonical final to its exact outer crash marker. */
export function syncRuntimeV2TerminalHarnessMarker(input: {
  readonly accepted: boolean;
  readonly audience: RuntimeV2ProjectionAudience;
  readonly run: RuntimeV2RunIdentity;
  readonly owner: HarnessRunMarker | null;
  readonly marker: HarnessRunMarker | null;
}): void {
  const { accepted, audience, run, owner, marker } = input;
  if (
    accepted && audience === "final" && marker?.status === "completed" &&
    owner?.runId === run.runId && owner.sessionKey === run.sessionKey &&
    owner.turnId === run.turnId && typeof owner.instanceId === "string" &&
    Number.isFinite(owner.startedAt)
  ) {
    const currentMarker = readHarnessRunMarker();
    if (
      getHarnessActionRunId(currentMarker) === getHarnessActionRunId(owner) &&
      currentMarker?.activeParentRunId === owner.activeParentRunId
    ) {
      // Its existing CAS fences foreign owner generations.
      persistHarnessRunMarkerIfOwned(marker, {
        runId: owner.runId,
        sessionKey: owner.sessionKey,
        turnId: run.turnId,
        instanceId: owner.instanceId,
        startedAt: owner.startedAt,
      });
    }
  }
}

/** Keep raw provider diagnostics out of the user-facing final projection. */
export function localizedRuntimeV2FinalProjection(
  aggregate: TurnAggregateV1,
  projection: RuntimeV2Projection,
  language: "zh" | "en",
): RuntimeV2Projection {
  if (aggregate.terminalOutcome?.reason === RUNTIME_CONTEXT_BUDGET_EXCEEDED) {
    const partial = aggregate.terminalOutcome.resultKind === "partial";
    const markdown = language === "en"
      ? [
          partial ? "### Partially completed" : "### Execution failed",
          "",
          "The current request exceeds the input budget and could not be sent to the model. Completed tool results and changes have been preserved.",
        ].join("\n")
      : [
          partial ? "### 已部分完成" : "### 执行失败",
          "",
          "当前请求超过输入预算，无法继续发送模型请求。已保留完成的工具结果和修改。",
        ].join("\n");
    return { ...projection, markdown };
  }
  if (aggregate.terminalOutcome?.reason === RUNTIME_MEMORY_BUDGET_INSUFFICIENT) {
    const partial = aggregate.terminalOutcome.resultKind === "partial";
    const markdown = language === "en"
      ? [
          partial ? "### Partially completed" : "### Execution failed",
          "",
          "Available system memory is currently too low to fit this local model request. Wait for high-memory background tasks to finish or free some memory, then retry. Completed tool results and changes have been preserved.",
        ].join("\n")
      : [
          partial ? "### 已部分完成" : "### 执行失败",
          "",
          "当前本机可用内存不足，无法容纳本次本地模型请求。请等待后台高内存任务结束或释放内存后重试；已保留完成的工具结果和修改。",
        ].join("\n");
    return { ...projection, markdown };
  }
  if (aggregate.terminalOutcome?.reason === PROVIDER_REQUEST_REJECTED) {
    const partial = aggregate.terminalOutcome.resultKind === "partial";
    const markdown = language === "en"
      ? [
          partial ? "### Partially completed" : "### Execution failed",
          "",
          "The model service rejected the request. Completed tool results and changes have been preserved.",
        ].join("\n")
      : [
          partial ? "### 已部分完成" : "### 执行失败",
          "",
          "模型服务拒绝了请求。已保留完成的工具结果和修改。",
        ].join("\n");
    return { ...projection, markdown };
  }
  if (
    aggregate.terminalOutcome?.reason ===
      "provider_transports_unavailable" ||
    aggregate.terminalOutcome?.reason === "provider_transport_exhausted"
  ) {
    const markdown = language === "en"
      ? [
          "### Execution failed",
          "",
          "The task did not finish because the configured model provider had no compatible request path available. No model response was accepted, and all committed evidence was preserved.",
        ].join("\n")
      : [
          "### 执行失败",
          "",
          "当前模型服务没有可用的兼容请求通道，本轮没有接受任何模型回复；已经保留全部已提交证据。",
        ].join("\n");
    return { ...projection, markdown };
  }
  const outcome = aggregate.terminalOutcome;
  const finalize = [...aggregate.events]
    .reverse()
    .find(
      (event) =>
        event.type === "command.scheduled" &&
        event.command.kind === "finalize_turn",
    );
  const finalizedMarkdown =
    finalize?.type === "command.scheduled"
      ? String(finalize.command.payload.finalMarkdown || "").trim()
      : "";
  if (language === "en" && outcome && (!finalizedMarkdown || outcome.resultKind === "partial")) {
    // Localize only a reproducible runtime projection. A matching heading
    // alone cannot authorize replacing provider-authored text after reload.
    const render = (locale: "zh" | "en") => buildRuntimeV2FinalProjection(
      aggregate, projection.id, outcome.resultKind, outcome.reason, finalizedMarkdown || undefined, locale);
    if (projection.markdown === render("zh").markdown) projection = render("en");
  }
  const markdown = displaySkillMentions(projection.markdown);
  return markdown === projection.markdown ? projection : { ...projection, markdown };
}

function terminalTurnStatus(resultKind: RuntimeV2ResultKind): "done" | "error" {
  return resultKind === "error" ? "error" : "done";
}

export function closeRuntimeV2CapsuleEvents(
  events: readonly MainThreadEvent[],
  aggregate: TurnAggregateV1,
  timestampMs: number,
): MainThreadEvent[] {
  const run = aggregate.run?.identity;
  if (!run) return [...events];
  return events.map((event) =>
    event.type === "progress.updated" &&
    event.threadId === run.sessionKey &&
    event.turnId === run.turnId &&
    event.runId === run.runId &&
    String(event.progress.dedupeKey || "").startsWith("runtime-v2:") &&
    String(event.progress.status || "running") === "running"
      ? withEventSchema({
          ...event,
          timestampMs,
          progress: { ...event.progress, status: "done" },
        })
      : event,
  );
}

function hasFinalProjectionBlock(
  taskFlow: readonly TaskBlock[],
  turnId: string,
  projection: RuntimeV2Projection,
): boolean {
  return taskFlow.some((block) =>
    block.turnId === turnId &&
    block.type === "agent" &&
    block.visibility === "assistant_final" &&
    (block.runtimeProjectionKey === projection.dedupeKey || block.content === projection.markdown),
  );
}

/**
 * Reconcile Store UI, turn metadata, events, and controls for a final Runtime v2
 * projection, demoting stale conflicting `assistant_final` blocks on the turn.
 */
export function reconcileRuntimeV2FinalStoreProjection(input: {
  readonly state: any;
  readonly aggregate: TurnAggregateV1;
  readonly projection: RuntimeV2Projection;
  readonly runtimeEvents: MainThreadEvent[];
  readonly taskFlow: TaskBlock[];
  readonly conversationTurns: any[];
  readonly language: "zh" | "en";
  readonly timestampMs: number;
  readonly nextTaskId: () => number;
}): {
  readonly deduped: boolean;
  readonly patch: Record<string, unknown>;
} {
  const { state, aggregate, projection, language, timestampMs } = input;
  const run = aggregate.run!.identity;
  let { runtimeEvents, taskFlow, conversationTurns } = input;

  const visibleProjection = localizedRuntimeV2FinalProjection(
    aggregate,
    projection,
    language,
  );
  const alreadyVisible = hasFinalProjectionBlock(taskFlow, run.turnId, visibleProjection);
  const finalBlockCount = taskFlow.filter((block: TaskBlock) =>
    block.type === "agent" &&
    block.turnId === run.turnId &&
    block.visibility === "assistant_final"
  ).length;
  const runCompleted = runtimeEvents.some((event: MainThreadEvent) =>
    event.type === "run.completed" && event.threadId === run.sessionKey &&
    event.turnId === run.turnId && event.runId === run.runId,
  );
  const turnCompleted = runtimeEvents.some((event: MainThreadEvent) =>
    event.type === "turn.completed" && event.threadId === run.sessionKey && event.turnId === run.turnId,
  );
  const elapsedTime = runtimeV2CompletedTurnElapsedSeconds(aggregate);
  if (elapsedTime !== undefined) {
    conversationTurns = conversationTurns.map((turn: any) =>
      turn.id === run.turnId && turn.elapsedTime !== elapsedTime ? { ...turn, elapsedTime } : turn);
  }
  const marker = state.harnessRunMarker;
  const markerClosed =
    marker?.runId !== run.runId ||
    marker?.status === "completed" ||
    marker?.status === "error";
  const controlsReleased =
    state.isGenerating !== true &&
    state.agentStatus !== "running" &&
    state.abortController == null &&
    state.activeActionRequest == null &&
    state.pendingToolCall == null &&
    markerClosed;
  const expectedTurnStatus = terminalTurnStatus(
    aggregate.terminalOutcome?.resultKind || "partial",
  );
  const matchingTurn = Array.isArray(conversationTurns)
    ? conversationTurns.find((turn: any) => turn?.id === run.turnId)
    : null;
  const turnSettled =
    !matchingTurn ||
    (matchingTurn.status === expectedTurnStatus &&
      matchingTurn.runtimeOutcome?.runId === run.runId);
  if (alreadyVisible && finalBlockCount === 1 && runCompleted && turnCompleted && controlsReleased && turnSettled) {
    return {
      deduped: true,
      patch: { runtimeEvents, taskFlow, conversationTurns },
    };
  }

  runtimeEvents = closeRuntimeV2CapsuleEvents(runtimeEvents, aggregate, timestampMs);
  if (!alreadyVisible) {
    const block: TaskBlock = {
      id: input.nextTaskId(),
      turnId: run.turnId,
      type: "agent",
      content: visibleProjection.markdown,
      streaming: false,
      hiddenProcess: false,
      visibility: "assistant_final",
      runtimeProjectionKey: visibleProjection.dedupeKey,
    };
    taskFlow = [
      ...taskFlow.map((candidate: TaskBlock) =>
        candidate.type === "agent" &&
        candidate.turnId === run.turnId &&
        candidate.visibility === "assistant_final"
          ? { ...candidate, visibility: "assistant_update" as const }
          : candidate
      ),
      block,
    ];
    conversationTurns = conversationTurns.map((turn: any) =>
      turn.id === run.turnId
        ? (() => {
            const nextTurn = {
              ...turn,
              ...(turn.collaboration?.state === "active" && {
                collaboration: { ...turn.collaboration,
                  state: aggregate.terminalOutcome?.resultKind === "success" && !hasOutstandingSessionWork(turn.collaboration)
                    ? "completed" :
                    aggregate.terminalOutcome?.resultKind === "canceled" ? "stopped" : "paused" },
              }),
              status: expectedTurnStatus,
              summary: visibleProjection.markdown,
              collapsed: false,
              processCollapsed: false,
              blockIds: turn.blockIds.includes(block.id)
                ? turn.blockIds
                : [...turn.blockIds, block.id],
              runtimeOutcome: {
                status: "completed" as const,
                reason:
                  aggregate.terminalOutcome?.reason ||
                  "runtime_v2_terminal",
                resultKind:
                  aggregate.terminalOutcome?.resultKind || "partial",
                runId: run.runId,
                parentRunId: run.parentRunId,
                updatedAt: timestampMs,
              },
            };
            const commands = scheduledCommandsByKey(aggregate);
            const nonFileSourceEvidenceIds = new Set(
              aggregate.events.flatMap((event) =>
                event.type === "tool.completed" && !isRuntimeV2FileVersionSourceReceipt(event, commands)
                  ? event.evidence.filter((item) => item.kind === "source").map((item) => item.id)
                  : [],
              ),
            );
            const inspectedFiles = aggregate.evidence
              .filter(
                (evidence) =>
                  evidence.kind === "source" &&
                  isRuntimeV2FileVersion(evidence.version) &&
                  !nonFileSourceEvidenceIds.has(evidence.id),
              )
              .map((evidence) => evidence.target);
            const durableContext = buildDurableTurnContext({
              turnId: run.turnId,
              turnBlocks: taskFlow.filter(
                (candidate: TaskBlock) =>
                  candidate.turnId === run.turnId,
              ),
              fallbackAssistantText: visibleProjection.markdown,
              inspectedFiles,
              now: timestampMs,
            });
            if (turn.collaboration?.state === "active") logCollaboration("closed", {
              batch: nextTurn.collaboration, reason: aggregate.terminalOutcome?.resultKind,
              applied: turn.collaboration.assignments.filter((a: {phase:string}) => a.phase === "applied").length,
            });
            return durableContext
              ? { ...nextTurn, durableContext }
              : nextTurn;
          })()
        : turn,
    );
  } else {
    if (finalBlockCount > 1) {
      let keptFinal = false;
      taskFlow = taskFlow.map((candidate: TaskBlock) => {
        if (
          candidate.type === "agent" &&
          candidate.turnId === run.turnId &&
          candidate.visibility === "assistant_final"
        ) {
          const matches =
            candidate.runtimeProjectionKey === visibleProjection.dedupeKey ||
            candidate.content === visibleProjection.markdown;
          if (matches && !keptFinal) {
            keptFinal = true;
            return candidate;
          }
          return { ...candidate, visibility: "assistant_update" as const };
        }
        return candidate;
      });
    }
    if (!turnSettled) {
      conversationTurns = conversationTurns.map((turn: any) =>
        turn.id === run.turnId
          ? {
              ...turn,
              status: expectedTurnStatus,
              summary: visibleProjection.markdown,
              collapsed: false,
              processCollapsed: false,
              runtimeOutcome: {
                status: "completed" as const,
                reason:
                  aggregate.terminalOutcome?.reason ||
                  "runtime_v2_terminal",
                resultKind:
                  aggregate.terminalOutcome?.resultKind || "partial",
                runId: run.runId,
                parentRunId: run.parentRunId,
                updatedAt: timestampMs,
              },
            }
          : turn,
      );
    }
  }

  const resultKind = aggregate.terminalOutcome?.resultKind || "partial";
  if (
    resultKind === "canceled" &&
    !runtimeEvents.some((event: MainThreadEvent) =>
      event.type === "run.aborted" &&
      event.threadId === run.sessionKey &&
      event.turnId === run.turnId &&
      event.runId === run.runId
    )
  ) {
    runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
      type: "run.aborted",
      threadId: run.sessionKey,
      turnId: run.turnId,
      runId: run.runId,
      parentRunId: run.parentRunId,
      timestampMs,
      reason: aggregate.terminalOutcome?.reason || "runtime_v2_canceled",
      message: visibleProjection.markdown,
    }));
  }
  if (!runCompleted) {
    runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
      type: "run.completed",
      threadId: run.sessionKey,
      turnId: run.turnId,
      runId: run.runId,
      parentRunId: run.parentRunId,
      timestampMs,
      resultKind,
      summary: visibleProjection.markdown,
    }));
  }
  if (!turnCompleted) {
    runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
      type: "turn.completed",
      threadId: run.sessionKey,
      turnId: run.turnId,
      timestampMs,
      resultKind,
    }));
  }
  const existingAgentMessages = Array.isArray(state.agentMessages)
    ? state.agentMessages
    : [];
  const agentMessages = existingAgentMessages.some((message: any) =>
    message?.role === "assistant" &&
    (
      String(message.runtimeTurnId || "").trim() === run.turnId ||
      String(message.content || "").trim() ===
        visibleProjection.markdown.trim()
    )
  )
    ? existingAgentMessages
    : [
        ...existingAgentMessages,
        {
          role: "assistant" as const,
          content: visibleProjection.markdown,
          runtimeTurnId: run.turnId,
        },
      ];

  return {
    deduped: false,
    patch: {
      runtimeEvents,
      taskFlow,
      conversationTurns,
      agentMessages,
      harnessRunMarker: marker?.runId === run.runId
        ? {
            ...marker,
            status: "completed",
            terminalResultKind: resultKind,
            closeReason: resultKind === "canceled"
              ? aggregate.terminalOutcome?.reason || "runtime_v2_canceled"
              : "runtime_v2_terminal",
            closedAt: timestampMs,
            updatedAt: timestampMs,
          }
        : marker,
      currentTurnExecutionConsent: { turnId: null, granted: false },
      activeActionRequest: null,
      pendingToolCall: null,
      agentStatus: resultKind === "error" && aggregate.strategy !== "chat" && aggregate.strategy !== "analyze" && !(aggregate.strategy === "plan" && !aggregate.sealedWorkPlan) ? "error" : "idle",
      isGenerating: false,
      abortController: null,
    },
  };
}
