import type { TurnAggregateV1 } from "./aggregate";
import type { RuntimeV2Command, RuntimeV2Projection, RuntimeV2ResultKind, RuntimeV2TerminalOutcome } from "./contracts";
import { uncertainEffects } from "./effectDispatch";
import type { RuntimeV2EventDraft } from "./events";
import type { RuntimeV2Ports } from "./ports";
import { buildRuntimeV2FinalProjection } from "./projection";
import { missingRequiredExecutionHandoff } from "./subagentHandoff";
import { runtimeV2TerminalProjection } from "./terminal";

export interface ControllerTerminalContext extends Pick<RuntimeV2Ports, "clockId" | "projection"> {
  readonly language?: "zh" | "en";
  state(): TurnAggregateV1;
  settle(command: RuntimeV2Command, status: "canceled" | "failed"): Promise<void>;
  commit(event: Extract<RuntimeV2EventDraft, {
    type: "run.aborted" | "phase.changed" | "run.completed" | "turn.completed";
  }>): Promise<TurnAggregateV1>;
  publish(projection: RuntimeV2Projection): Promise<void>;
}

export async function finishControllerRun(
  context: ControllerTerminalContext,
  resultKind: RuntimeV2ResultKind,
  reason: string,
  finalMarkdown?: string,
): Promise<void> {
  const state = context.state();
  if (state.terminalOutcome) { await resumeControllerTerminal(context); return; }
  const run = state.run;
  if (!run) throw new Error("Runtime v2 Run is not active.");
  for (const command of [...state.scheduledCommands]) {
    await context.settle(
      command,
      resultKind === "canceled" ? "canceled" : "failed",
    );
  }
  if (
    resultKind === "canceled" &&
    !context.state().events.some((event) => event.type === "run.aborted")
  ) {
    await context.commit({
      type: "run.aborted",
      run: run.identity,
      reason,
    });
  }
  if (context.state().phase !== "finalizing") {
    await context.commit({
      type: "phase.changed",
      run: run.identity,
      phase: "finalizing",
      reason: "terminal_outcome_preparation",
    });
  }
  const latest = context.state();
  if (resultKind === "success" && missingRequiredExecutionHandoff(latest)) {
    resultKind = "partial";
    reason = context.language === "en"
      ? "The parent finished its work, but the requested subagent report was not delivered."
      : "主任务已完成，但本轮未收到用户明确要求的子智能体报告。";
    finalMarkdown = finalMarkdown ? `> ${reason}\n\n${finalMarkdown}` : reason;
  }
  const uncertain = uncertainEffects(latest);
  if ((resultKind === "success" || resultKind === "partial") && uncertain.length) {
    resultKind = latest.evidence.some(item => item.kind === "mutation") ? "partial" : "blocked";
    const tools = [...new Set(uncertain.map(item => String(item.payload.toolName)))].slice(0, 8).join(", ");
    reason = context.language === "en"
      ? "An interrupted operation has no saved result (" + tools + "). I did not repeat it. Check the outcome before retrying."
      : "中断时有操作未保存结果（" + tools + "），可能已经执行。已避免重复操作，请先核对实际结果。";
    finalMarkdown = reason;
  }
  const finalProjection = buildRuntimeV2FinalProjection(
    latest,
    context.clockId.nextId("final"),
    resultKind,
    reason,
    finalMarkdown,
  );
  const outcome: RuntimeV2TerminalOutcome = {
    resultKind,
    reason,
    completedAt: context.clockId.now(),
    finalProjectionId: finalProjection.id,
  };
  await context.commit({
    type: "run.completed",
    run: run.identity,
    outcome,
    finalProjection,
  });
  await resumeControllerTerminal(context);
}

/** Finish the durable terminal transaction after any interruption boundary.
 * Replaying an existing projection does not append another final event. */
export async function resumeControllerTerminal(context: ControllerTerminalContext): Promise<boolean> {
  const state = context.state();
  const run = state.run;
  const outcome = state.terminalOutcome;
  if (!run) return false;
  if (!outcome) {
    if (state.phase !== "finalizing") return false;
    const pending = [...state.events].reverse().find((event) => event.type === "command.scheduled" && event.command.kind === "finalize_turn");
    if (pending?.type !== "command.scheduled") return false;
    await finishControllerRun(context, pending.command.payload.resultKind as RuntimeV2ResultKind,
      String(pending.command.payload.resultReason || ""), String(pending.command.payload.finalMarkdown || ""));
    return true;
  }
  const published = state.events.find((event) => event.type === "projection.published" && event.projectionId === outcome.finalProjectionId);
  const finalProjection = runtimeV2TerminalProjection(state)!;
  if (published?.type === "projection.published") {
    await context.projection.publish({ aggregate: state, audience: finalProjection.audience, projection: finalProjection, event: published });
  } else await context.publish(finalProjection);
  if (state.events.some((event) => event.type === "turn.completed")) return true;
  await context.commit({
    type: "turn.completed",
    turn: context.state().turn,
    runId: run.identity.runId,
    outcome,
  });
  return true;
}
