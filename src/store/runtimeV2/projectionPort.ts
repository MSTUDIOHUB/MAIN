import { getToolTarget } from "../../lib/toolTarget";
import { shouldPublishPublicCommentary } from "../../lib/languageContract";
import type { HarnessRunMarker } from "../../lib/harnessCrashTelemetry";
import {
  appendRuntimeEvent,
  withEventSchema,
  type MainThreadEvent,
} from "../../lib/turnEvents";
import type { ProgressTaskBlock, TaskBlock } from "../../lib/taskTypes";
import {
  deriveTurnRuntimePhaseForTool,
} from "../../lib/turnPhase";
import {
  runtimeV2StructuredActionMarkdown,
  UPDATE_RUNTIME_V2_TASKS_TOOL_NAME,
} from "../../lib/runtime-v2";
import type {
  ProjectionPort,
  RuntimeV2Command,
  RuntimeV2Projection,
  RuntimeV2ProjectionAudience,
  TurnAggregateV1,
} from "../../lib/runtime-v2";
import { runtimeV2ExecutionContractLogFields } from "./executionContractAdvance";
import { reconcileRuntimeV2SubagentEvents, subagentCommandTarget } from "./subagentProjection";
import { reconcileRuntimeV2TimelineBlocks } from "./projectionTimeline";
import { isValidationVisualSystemBlock } from "../../lib/validationVisual";
import type { runtimeV2UnityGameViewAttachment } from "./executionUnityGameView";
import type { RuntimeV2ProjectedVisualAttachment } from "./executionValidationVisual";
import {
  closeRuntimeV2CapsuleEvents,
  reconcileRuntimeV2FinalStoreProjection,
  syncRuntimeV2TerminalHarnessMarker,
} from "./projectionTerminal";

type StoreGet = () => any;
type StoreSet = (patchOrUpdater: any) => void;

export interface RuntimeV2ProjectionStoreAdapterInput {
  readonly get: StoreGet;
  readonly set: StoreSet;
  readonly nextTaskId: () => number;
  readonly language: "zh" | "en";
  readonly logStoreEvent: (event: string, data?: Record<string, unknown>) => void;
  readonly getUnityGameViewAttachment?: (aggregate: TurnAggregateV1) => ReturnType<typeof runtimeV2UnityGameViewAttachment>;
  readonly getValidationVisualAttachments?: (aggregate: TurnAggregateV1) => readonly RuntimeV2ProjectedVisualAttachment[];
}

function phaseFor(aggregate: TurnAggregateV1): ProgressTaskBlock["phase"] {
  const phases: Record<TurnAggregateV1["phase"], ProgressTaskBlock["phase"]> = {
    preparing: "understanding",
    observing: "investigating",
    planning: "investigating",
    reviewing: "investigating",
    acting: "editing",
    validating: "verifying",
    finalizing: "summarizing",
    completed: "summarizing",
  };
  return phases[aggregate.phase];
}

function commandTool(command: RuntimeV2Command | undefined): string {
  if (!command) return "";
  if (command.kind === "execute_tool") return String(command.payload.toolName || "").trim();
  if (command.kind === "execute_validation") {
    return String(command.payload.toolName || "run_command").trim();
  }
  if (command.kind === "collect_observation") return "get_project_skeleton";
  if (command.kind === "schedule_subagents") return "spawn_subagent";
  if (command.kind === "join_subagents") return "wait_subagents";
  return command.kind;
}

function commandTarget(command: RuntimeV2Command, aggregate: TurnAggregateV1): string {
  const childTarget = subagentCommandTarget(command, aggregate);
  if (childTarget !== undefined) return childTarget;
  const args = command.payload.arguments;
  if (args && typeof args === "object" && !Array.isArray(args)) {
    return getToolTarget(commandTool(command), args as Record<string, unknown>);
  }
  return String(command.payload.target || command.payload.objective || "").trim();
}

function projectionProgressKey(aggregate: TurnAggregateV1, projection: RuntimeV2Projection): string {
  return `runtime-v2:${aggregate.turn.turnId}:${projection.dedupeKey}`;
}

function timelineProgressKey(aggregate: TurnAggregateV1, projection: RuntimeV2Projection): string {
  return `runtime-v2-timeline:${aggregate.turn.turnId}:${projection.dedupeKey}`;
}

function isRuntimeOwnedPlanArtifactCommand(command: RuntimeV2Command | undefined): boolean {
  return command?.kind === "execute_tool" &&
    command.payload.runtimeOwnedPlanArtifact === true;
}

function isInternalTimelineCommand(command: RuntimeV2Command | undefined): boolean {
  return !command ||
    command.kind === "request_model" ||
    command.kind === "finalize_turn" ||
    command.kind === "publish_projection" ||
    command.payload.runtimeControlPlane === true ||
    commandTool(command) === UPDATE_RUNTIME_V2_TASKS_TOOL_NAME ||
    isRuntimeOwnedPlanArtifactCommand(command);
}

function timelineTitle(
  command: RuntimeV2Command,
  target: string,
  language: "zh" | "en",
  strategy: TurnAggregateV1["strategy"],
): string {
  const codeTarget = target ? `\`${target.replace(/`/g, "")}\`` : "";
  if (language === "en") {
    if (command.kind === "collect_observation") return "Collect relevant workspace evidence";
    if (command.kind === "request_model") {
      const mode = String(command.payload.mode || "");
      if (mode === "chat") return "Compose a conversation reply";
      if (mode === "analyze") return "Compose an evidence-backed workspace answer";
      if (mode === "plan") return "Synthesize the evidence into a repair plan";
      if (mode === "execute") return "Select the next evidence-backed edit";
      if (mode === "validate") return "Evaluate the acceptance criteria";
      return "Evaluate the current evidence";
    }
    if (command.kind === "execute_validation") return codeTarget ? `Validate with ${codeTarget}` : "Run finite validation";
    if (command.kind === "execute_tool") return codeTarget ? `Run ${commandTool(command)} on ${codeTarget}` : `Run ${commandTool(command)}`;
    if (command.kind === "schedule_subagents") return "Start scoped child collaboration";
    if (command.kind === "join_subagents") return command.payload.deferredJobIds
      ? "Check for independent work while children continue" : "Join child evidence or staged mutations";
    if (command.kind === "finalize_turn") {
      return strategy === "chat" || strategy === "analyze"
        ? "Finish the conversation reply"
        : "Prepare the verified result";
    }
    return "Publish structured task state";
  }
  if (command.kind === "collect_observation") return "收集与问题相关的工作区证据";
  if (command.kind === "request_model") {
    const mode = String(command.payload.mode || "");
    if (mode === "chat") return "结合当前对话组织完整回复";
    if (mode === "analyze") return "结合工作区只读证据组织完整答复";
    if (mode === "plan") return "把已确认的证据整理成修复计划";
    if (mode === "execute") return "根据证据选择下一项修改";
    if (mode === "validate") return "根据验收条件判断当前结果";
    return "根据当前证据判断根本原因";
  }
  if (command.kind === "execute_validation") return codeTarget ? `使用 ${codeTarget} 执行验证` : "执行有限验证";
  if (command.kind === "execute_tool") return codeTarget ? `对 ${codeTarget} 执行 ${commandTool(command)}` : `执行 ${commandTool(command)}`;
  if (command.kind === "schedule_subagents") return "启动范围明确的子智能体协作";
  if (command.kind === "join_subagents") return command.payload.deferredJobIds
    ? "子智能体继续运行，主会话核对独立工作" : "汇合子智能体证据或暂存修改";
  if (command.kind === "finalize_turn") {
    return strategy === "chat" || strategy === "analyze"
      ? "整理本轮对话的完整回复"
      : "整理已验证的执行结果";
  }
  return "同步结构化任务状态";
}

function compactRunStatusTarget(target: string, language: "zh" | "en"): string {
  const normalized = String(target || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  return (parts[parts.length - 1] || normalized).slice(0, 72) ||
    (language === "zh" ? "当前工作区" : "current workspace");
}

function runStatusTitle(
  aggregate: TurnAggregateV1,
  command: RuntimeV2Command | undefined,
  target: string,
  language: "zh" | "en",
): string {
  if (command?.kind === "execute_tool" || command?.kind === "execute_validation") {
    const tool = commandTool(command);
    const name = compactRunStatusTarget(target, language);
    const read = /^(?:read_file|read_document|get_file_outline|code_ast_query|git_status|git_diff|analyze_tabular_document|query_tabular_document|knowledge_get_excerpt)$/i.test(tool);
    const search = /^(?:list_directory|get_project_skeleton|glob_search|grep_search|find_symbol_references|repo_map_status|repo_map_search|repo_map_context|repo_map_files|repo_map_impact|index_workspace_documents|knowledge_search)$/i.test(tool);
    const edit = /^(?:write_file|replace_in_file|apply_patch|delete_workspace_path)$/i.test(tool);
    const commandLine = /^(?:run_command|execute_command|send_pty_input|read_pty_|get_pty_status|clear_pty_buffer)/i.test(tool);
    const browser = /browser/i.test(tool);
    if (language === "en") {
      if (read) return `Reading ${name}`;
      if (search) return `Searching ${name}`;
      if (edit) return `Editing ${name}`;
      if (commandLine) return `Running ${name}`;
      if (browser) return `Validating ${name}`;
    } else {
      if (read) return `正在读取 ${name}`;
      if (search) return `正在搜索 ${name}`;
      if (edit) return `正在编辑 ${name}`;
      if (commandLine) return `正在运行 ${name}`;
      if (browser) return `正在验证 ${name}`;
    }
  }
  if (command) {
    return timelineTitle(command, target, language, aggregate.strategy).replace(/`/g, "");
  }
  const phaseTitles: Record<TurnAggregateV1["phase"], { zh: string; en: string }> = {
    preparing: { zh: "正在准备执行", en: "Preparing" },
    observing: { zh: "正在收集证据", en: "Collecting evidence" },
    planning: { zh: "正在形成计划", en: "Preparing the plan" },
    reviewing: { zh: "正在等待审核", en: "Waiting for review" },
    acting: { zh: "正在实施修改", en: "Implementing the change" },
    validating: { zh: "正在验证结果", en: "Validating the result" },
    finalizing: { zh: "正在整理结论", en: "Preparing the conclusion" },
    completed: { zh: "任务已结束", en: "Run completed" },
  };
  return phaseTitles[aggregate.phase][language];
}

function comparableRunStatusText(value: string): string {
  return String(value || "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[。.!！?？]+$/g, "")
    .toLocaleLowerCase();
}

function buildTimelineToolBlock(input: {
  aggregate: TurnAggregateV1;
  command: RuntimeV2Command;
  projection: RuntimeV2Projection;
  id: number;
  language: "zh" | "en";
}): Extract<TaskBlock, { type: "tool" }> {
  const run = input.aggregate.run!.identity;
  const target = input.command.kind === "collect_observation"
    ? run.sessionKey : commandTarget(input.command, input.aggregate);
  const tool = commandTool(input.command);
  return {
    id: input.id,
    turnId: run.turnId,
    type: "tool",
    toolName: tool,
    executionName: tool,
    target,
    status: "running",
    toolStatus: "running",
    toolCallId: input.command.idempotencyKey,
    turnPhase: deriveTurnRuntimePhaseForTool({
      toolName: tool,
      target,
      language: input.language,
      status: "running",
    }),
    intentSummary: timelineTitle(
      input.command,
      target,
      input.language,
      input.aggregate.strategy,
    ),
    runId: run.runId,
    parentRunId: run.parentRunId,
    dedupeKey: timelineProgressKey(input.aggregate, input.projection),
  };
}


/** Rebuild only previously published rows. No provider, command dispatch,
 * active state or permissions participate in a cold transcript repair. */
export function restoredExecutionTimeline(
  aggregate: TurnAggregateV1, language: "zh" | "en", nextId: () => number,
): TaskBlock[] {
  const run = aggregate.run?.identity;
  if (!run) return [];
  const commands = new Map<string, RuntimeV2Command>();
  const rows: TaskBlock[] = [];
  const seen = new Set<string>();
  for (const event of aggregate.events) {
    if (event.type === "command.scheduled" && event.command.run.runId === run.runId) {
      commands.set(`${run.turnId}:command:${event.command.idempotencyKey}`, event.command);
    }
    if (event.type !== "projection.published" || event.run.runId !== run.runId || !event.projection) continue;
    const projection = event.projection;
    if (seen.has(projection.dedupeKey)) continue;
    if (event.audience === "timeline") {
      const command = commands.get(projection.dedupeKey);
      if (!command || isInternalTimelineCommand(command)) continue;
      rows.push(buildTimelineToolBlock({ aggregate, command, projection, id: nextId(), language }));
    } else if (event.audience === "chat_milestone" && shouldPublishPublicCommentary(projection.markdown, language).allow) {
      rows.push({ id: nextId(), turnId: run.turnId, type: "agent", content: projection.markdown,
        streaming: false, hiddenProcess: false, visibility: "assistant_update", runtimeProjectionKey: projection.dedupeKey });
    } else continue;
    seen.add(projection.dedupeKey);
  }
  return reconcileRuntimeV2TimelineBlocks(rows, aggregate, aggregate.updatedAt, language)
    .filter(row => row.type !== "tool" || row.toolStatus !== "running");
}

function ensureRuntimeV2RunStartedEvent(
  events: readonly MainThreadEvent[],
  aggregate: TurnAggregateV1,
  fallbackTimestampMs: number,
): MainThreadEvent[] {
  const run = aggregate.run?.identity;
  if (!run) return [...events];
  if (events.some((event) =>
    event.type === "run.started" &&
    event.threadId === run.sessionKey &&
    event.turnId === run.turnId &&
    event.runId === run.runId
  )) {
    return [...events];
  }
  const admittedAt = aggregate.events.find((event) => event.type === "run.started")?.at;
  return appendRuntimeEvent([...events], withEventSchema({
    type: "run.started",
    threadId: run.sessionKey,
    turnId: run.turnId,
    runId: run.runId,
    parentRunId: run.parentRunId,
    timestampMs: admittedAt || fallbackTimestampMs,
  }));
}

function ownsProjection(state: any, aggregate: TurnAggregateV1): boolean {
  const run = aggregate.run?.identity;
  const marker = state?.harnessRunMarker;
  if (!run || !marker) return false;
  return marker.sessionKey === run.sessionKey &&
    marker.turnId === run.turnId &&
    marker.runId === run.runId &&
    (marker.status === "running" || marker.status === "paused" || marker.status === "completed");
}

/**
 * Audience-specific presentation of committed runtime state. Capsule may be
 * derived directly from a committed action or receipt. Presentation never
 * writes lifecycle state back into the controller.
 */
export function createRuntimeV2ProjectionPort(
  input: RuntimeV2ProjectionStoreAdapterInput,
): ProjectionPort {
  return {
    async publish({ aggregate, audience, projection }) {
      const timestampMs = Date.now();
      const run = aggregate.run?.identity;
      if (!run) return;
      const harnessOwner = input.get()?.harnessRunMarker as HarnessRunMarker | null;
      let projectedChildLifecycle = false;
      let projectedFinal = false;
      let storeDisposition:
        | "owner_mismatch"
        | "projected"
        | "deduped"
        | "suppressed_internal" = "owner_mismatch";
      input.set((state: any) => {
        if (!ownsProjection(state, aggregate)) return {};
        storeDisposition = "projected";
        let runtimeEvents = ensureRuntimeV2RunStartedEvent(
          state.runtimeEvents || [],
          aggregate,
          timestampMs,
        );
        const previousEvent = runtimeEvents[runtimeEvents.length - 1];
        runtimeEvents = reconcileRuntimeV2SubagentEvents(
          runtimeEvents,
          aggregate,
          state,
          input.language,
        );
        projectedChildLifecycle = runtimeEvents[runtimeEvents.length - 1] !== previousEvent;
        let taskFlow = state.taskFlow || [];
        let conversationTurns = state.conversationTurns || [];
        // Reconcile only the bounded presentation facts committed by the
        // effect adapter. Raw provider/tool transport payloads remain outside
        // TaskFlow, while real targets, summaries and diffs stay inspectable.
        taskFlow = reconcileRuntimeV2TimelineBlocks(taskFlow, aggregate, timestampMs, input.language);
        const visualAttachments: RuntimeV2ProjectedVisualAttachment[] = [
          ...(input.getValidationVisualAttachments?.(aggregate) ?? []),
        ];
        const legacyUnityAttachment = input.getUnityGameViewAttachment?.(aggregate);
        if (legacyUnityAttachment && !visualAttachments.some((item) => item.image.id === legacyUnityAttachment.image.id)) {
          visualAttachments.push({
            variant: "unity_game_view_capture",
            ...legacyUnityAttachment,
          });
        }
        for (const attachment of visualAttachments) {
          if (taskFlow.some((block: TaskBlock) =>
            isValidationVisualSystemBlock(block) &&
            block.turnId === run.turnId &&
            block.type === "system" &&
            block.image?.id === attachment.image.id)) {
            continue;
          }
          const toolIndex = taskFlow.findIndex((block: TaskBlock) =>
            block.type === "tool" && block.turnId === run.turnId &&
            block.runId === run.runId && block.toolCallId === attachment.toolCallId);
          let insertTaskIndex = toolIndex >= 0 ? toolIndex + 1 : -1;
          let anchorId = toolIndex >= 0 ? taskFlow[toolIndex].id : null;
          if (toolIndex >= 0) {
            while (
              insertTaskIndex < taskFlow.length &&
              isValidationVisualSystemBlock(taskFlow[insertTaskIndex]) &&
              taskFlow[insertTaskIndex]?.turnId === run.turnId &&
              taskFlow[insertTaskIndex]?.type === "system" &&
              (taskFlow[insertTaskIndex] as Extract<TaskBlock, { type: "system" }>).validationVisual?.toolCallId === attachment.toolCallId
            ) {
              anchorId = taskFlow[insertTaskIndex].id;
              insertTaskIndex += 1;
            }
          }
          if (insertTaskIndex < 0) {
            let lastTurnIndex = -1;
            for (let idx = taskFlow.length - 1; idx >= 0; idx -= 1) {
              if (taskFlow[idx]?.turnId === run.turnId) {
                lastTurnIndex = idx;
                break;
              }
            }
            if (lastTurnIndex >= 0) insertTaskIndex = lastTurnIndex + 1;
          }
          if (insertTaskIndex >= 0) {
            const captureBlock: TaskBlock = {
              id: input.nextTaskId(),
              turnId: run.turnId,
              type: "system",
              variant: attachment.variant,
              content: "",
              image: attachment.image,
              ...(attachment.validationVisual ? { validationVisual: attachment.validationVisual } : {}),
            };
            taskFlow = [...taskFlow.slice(0, insertTaskIndex), captureBlock, ...taskFlow.slice(insertTaskIndex)];
            conversationTurns = conversationTurns.map((turn: any) => {
              if (turn.id !== run.turnId) return turn;
              const anchorBlockIndex = anchorId !== null ? turn.blockIds.indexOf(anchorId) : -1;
              const insertAt = anchorBlockIndex >= 0 ? anchorBlockIndex + 1 : turn.blockIds.length;
              return {
                ...turn,
                blockIds: [...turn.blockIds.slice(0, insertAt), captureBlock.id, ...turn.blockIds.slice(insertAt)],
              };
            });
          }
        }

        if (audience === "capsule_live") {
          runtimeEvents = closeRuntimeV2CapsuleEvents(runtimeEvents, aggregate, timestampMs);
          const command = aggregate.scheduledCommands[0];
          const tool = commandTool(command);
          const target = (command && commandTarget(command, aggregate)) || aggregate.evidence[aggregate.evidence.length - 1]?.target || "";
          const title = runStatusTitle(aggregate, command, target, input.language);
          const structuredAction = command
            ? runtimeV2StructuredActionMarkdown(command, aggregate)
            : projection.markdown;
          const summary = comparableRunStatusText(title) === comparableRunStatusText(structuredAction)
            ? ""
            : structuredAction;
          runtimeEvents = appendRuntimeEvent(runtimeEvents, withEventSchema({
            type: "progress.updated",
            threadId: run.sessionKey,
            turnId: run.turnId,
            runId: run.runId,
            parentRunId: run.parentRunId,
            timestampMs,
            progress: {
              phase: phaseFor(aggregate),
              title,
              status: "running",
              action: projection.markdown,
              ...(summary ? { summary } : {}),
              tool,
              target,
              canonicalTarget: target,
              audience: "user",
              dedupeKey: projectionProgressKey(aggregate, projection),
            },
          }));
        } else if (audience === "chat_milestone") {
          const milestoneLanguage = shouldPublishPublicCommentary(projection.markdown, input.language);
          if (!milestoneLanguage.allow) {
            storeDisposition = "suppressed_internal";
            if (milestoneLanguage.reason === "language_mismatch") {
              input.logStoreEvent("runtime_v2_commentary_language_suppressed", {
                turnId: run.turnId,
                runId: run.runId,
                phase: aggregate.phase,
                audience,
                targetLanguage: input.language,
                detectedLanguage: milestoneLanguage.detectedLanguage,
                hanCount: milestoneLanguage.hanCount,
                latinWords: milestoneLanguage.latinWords,
              });
            }
          } else if (!taskFlow.some((block: TaskBlock) => block.type === "agent" && block.turnId === run.turnId &&
            block.visibility === "assistant_update" && block.runtimeProjectionKey === projection.dedupeKey)) {
            const block: TaskBlock = {
              id: input.nextTaskId(),
              turnId: run.turnId,
              type: "agent",
              content: projection.markdown,
              streaming: false,
              hiddenProcess: false,
              visibility: "assistant_update",
              runtimeProjectionKey: projection.dedupeKey,
            };
            taskFlow = [...taskFlow, block];
            conversationTurns = conversationTurns.map((turn: any) =>
              turn.id === run.turnId && !turn.blockIds.includes(block.id)
                ? { ...turn, blockIds: [...turn.blockIds, block.id] }
                : turn,
            );
          } else {
            storeDisposition = "deduped";
          }
        } else if (audience === "timeline") {
          const command = aggregate.scheduledCommands[0];
          const dedupeKey = timelineProgressKey(aggregate, projection);
          if (isInternalTimelineCommand(command)) {
            // Provider turns, control-plane submissions and runtime-owned
            // artifacts remain auditable in the ledger. Timeline is reserved
            // for concrete tools, validations and child work visible to users.
            storeDisposition = "suppressed_internal";
          } else if (
            command &&
            !taskFlow.some((block: TaskBlock) =>
              (block.type === "progress" || block.type === "tool") &&
              block.turnId === run.turnId &&
              block.runId === run.runId &&
              block.dedupeKey === dedupeKey
            )
          ) {
            const block = buildTimelineToolBlock({
              aggregate,
              command,
              projection,
              id: input.nextTaskId(),
              language: input.language,
            });
            taskFlow = [...taskFlow, block];
            conversationTurns = conversationTurns.map((turn: any) =>
              turn.id === run.turnId && !turn.blockIds.includes(block.id)
                ? { ...turn, blockIds: [...turn.blockIds, block.id] }
                : turn,
            );
          } else {
            storeDisposition = "deduped";
          }
        } else if (audience === "final") {
          const reconciled = reconcileRuntimeV2FinalStoreProjection({
            state,
            aggregate,
            projection,
            runtimeEvents,
            taskFlow,
            conversationTurns,
            language: input.language,
            timestampMs,
            nextTaskId: input.nextTaskId,
          });
          if (reconciled.deduped) {
            storeDisposition = "deduped";
            return reconciled.patch;
          }
          projectedFinal = true;
          return reconciled.patch;
        }

        return { runtimeEvents, taskFlow, conversationTurns };
      });
      const accepted = storeDisposition !== "owner_mismatch";
      const projectedState = input.get();
      syncRuntimeV2TerminalHarnessMarker({
        accepted,
        audience,
        run,
        owner: harnessOwner,
        marker: projectedState?.harnessRunMarker as HarnessRunMarker | null,
      });
      // Capsule snapshots and internal timeline rows repeat facts recorded by
      // their owning command. UI publication still happens above.
      if (accepted && !projectedChildLifecycle && (audience === "capsule_live" ||
        (audience === "timeline" && isInternalTimelineCommand(aggregate.scheduledCommands[0])))) return;
      const projectedRuntimeEvents = Array.isArray(projectedState?.runtimeEvents)
        ? projectedState.runtimeEvents as MainThreadEvent[]
        : [];
      const projectedTaskFlow = Array.isArray(projectedState?.taskFlow)
        ? projectedState.taskFlow as TaskBlock[]
        : [];
      input.logStoreEvent(
        accepted && (audience !== "final" || projectedFinal)
          ? "runtime_v2_projection_published"
          : "runtime_v2_projection_skipped",
        {
          audience: audience as RuntimeV2ProjectionAudience,
          projectionId: projection.id,
          turnId: run.turnId,
          runId: run.runId,
          storeDisposition,
          projectionKind: projection.kind,
          ...(audience === "final" ? runtimeV2ExecutionContractLogFields(aggregate) : {}),
          ...(aggregate.terminalOutcome ? { resultKind: aggregate.terminalOutcome.resultKind, reason: aggregate.terminalOutcome.reason, finalProjectionId: aggregate.terminalOutcome.finalProjectionId } : {}),
          dedupeKey: projection.dedupeKey.slice(0, 240),
          dedupeKeyChars: projection.dedupeKey.length,
          markdownChars: projection.markdown.length,
          timelineRecordCount: projectedTaskFlow.filter((block) =>
            (block.type === "progress" || block.type === "tool") &&
            block.turnId === run.turnId &&
            block.runId === run.runId &&
            String(block.dedupeKey || "").startsWith("runtime-v2-timeline:")
          ).length,
          subagentRecordCount: projectedRuntimeEvents.filter((event) =>
            event.type === "subagent.created" &&
            event.turnId === run.turnId
          ).length,
        },
      );
    },
  };
}
