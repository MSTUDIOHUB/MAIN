import { mainGoalProgress, mainOperationTool, sameMainSessionRun, type MainOperationReceipt, type MainResultReceipt } from "../mainOperations";
import type { TurnAggregateV1 } from "./aggregate";

// Only definite pre-admission failures. A busy session or stale target can
// be inspected and corrected. An uncertain dispatch must be reconciled.
const rejectedLaunch = {
  task_intent_unavailable: ["无法确认委派任务的目标及限制", "could not verify the assignment and its limits"],
  recursion_depth_exceeded: ["受委派的会话不能再次派发任务或控制工作台", "delegated sessions cannot dispatch further work or control MAIN"],
  provider_changed: ["确认任务时所选模型发生变化", "the selected model changed during admission"],
} as const;
type AdmissionFailure = keyof typeof rejectedLaunch;

/** Only executed built-ins from this attempt contribute. The same ledger
 * drives goal visibility, acknowledgement and final acceptance. */
export function mainOperationProgress(state: TurnAggregateV1) {
  const request = state.objective?.completionRequirement;
  const run = state.run?.identity;
  if (!run || request?.kind !== "requested_operation" || request.channel !== "external" ||
      !request.mainOperations?.length) return [];
  const commands = new Map<string, { name: string; index?: number }>();
  const rejected = new Map<number, AdmissionFailure>();
  const receipts: MainOperationReceipt[] = [];
  const results: MainResultReceipt[] = [];
  for (const event of state.events) {
    if (!("run" in event) || event.run.runId !== run.runId || event.run.attemptId !== run.attemptId) continue;
    if (event.type === "command.scheduled" && event.command.kind === "execute_tool") {
      const payload = event.command.payload;
      const index = (payload.arguments as Record<string, unknown> | undefined)?.request_index ??
        (request.mainOperations.length === 1 ? 0 : undefined);
      commands.set(event.command.idempotencyKey, { name: String(payload.toolName),
        index: typeof index === "number" && Number.isSafeInteger(index) ? index : undefined });
    }
    if (event.type !== "tool.completed" || event.receiptOrigin === "replayed") continue;
    const command = commands.get(event.idempotencyKey);
    if (!command) continue;
    const { name, index } = command;
    if (event.status === "failed" && index !== undefined && request.mainOperations[index]?.mode &&
        request.mainOperations[index]?.operation === name && event.failureReasonCode &&
        Object.prototype.hasOwnProperty.call(rejectedLaunch, event.failureReasonCode)) {
      rejected.set(index, event.failureReasonCode as AdmissionFailure);
    }
    if (event.status !== "succeeded" || !event.evidence.some(e => e.kind === "tool")) continue;
    if (event.mainOperation && event.effectKind === "external_operation" &&
        name === mainOperationTool(event.mainOperation.operation)) receipts.push(event.mainOperation);
    if (name === "monitor_workspace_sessions" && event.sessionResults) {
      for (const result of event.sessionResults) {
        if (receipts.some(r => sameMainSessionRun(result, r))) results.push(result);
      }
    }
  }
  return mainGoalProgress(request.mainOperations, receipts, results).map(item => ({
    ...item, rejection: item.receipt ? undefined : rejected.get(item.index),
  }));
}

/** During a pure creation request a monitor refers only to the children
 * accepted here. A workspace inspection or mixed request keeps its scope. */
export function mainMonitorTargets(progress: ReturnType<typeof mainOperationProgress>, requested: unknown) {
  if (!progress.length || progress.some(({ goal }) =>
      goal.operation !== "create_workspace_session" && goal.operation !== "new_session")) return;
  const targets = progress.flatMap(({ receipt }) => receipt?.runId && receipt.sessionId ? [receipt.sessionId] : []);
  const ids = String(requested ?? "").trim();
  if (!targets.length || (ids && ids.split(",").some(id => !targets.includes(Number(id.trim()))))) {
    return { ok: false as const, sessionIds: targets, errorCode: "MAIN_OPERATION_MISMATCH",
      message: "Monitor only admitted session IDs. Omit session_ids to monitor those children." };
  }
  return { ok: true as const, ids: ids || targets.join(",") };
}

/** A terminal child result cannot improve by polling or by launching another
 * worker. Finish once all requested actions are accounted for. Other goals
 * and newer guidance must still get a chance to run. */
export function mainSessionIncomplete(state: TurnAggregateV1, language: "zh" | "en") {
  const requirement = state.objective.completionRequirement;
  if (requirement?.kind !== "requested_operation" || requirement.channel !== "external" ||
      !requirement.mainOperations?.some(g => g.mode) || state.run?.status !== "running" ||
      state.pendingToolCalls.length || state.scheduledCommands.length || state.workPlan ||
      state.subagents.some(job => job.status === "running" || job.status === "queued") ||
      state.events.some(e => e.type === "guidance.admitted")) return;
  const progress = mainOperationProgress(state);
  if (progress.some(item => !item.confirmed && !item.result && !item.rejection)) return;
  const failed = progress.filter(item => !item.confirmed);
  if (!failed.length) return;
  const en = language === "en";
  const labels: Record<string, string> = en
    ? { error: "failed", partial: "partially completed", blocked: "blocked", canceled: "canceled" }
    : { error: "执行失败", partial: "部分完成", blocked: "受阻", canceled: "已取消" };
  const details = failed.map(({ result, rejection, index }) => rejection
    ? en ? `Task ${index + 1} did not start, ${rejectedLaunch[rejection][1]}`
      : `第 ${index + 1} 项未启动，${rejectedLaunch[rejection][0]}`
    : `#${result!.sessionId} ${labels[result!.resultKind] ?? (en ? "unfinished" : "未完成")}`);
  const partial = failed.length < progress.length || failed.some(item => item.result?.resultKind === "partial");
  const hasSession = failed.some(item => item.result);
  const reason = en
    ? `Delegated work did not finish successfully. ${details.join(", ")}.` + (hasSession ? " See the corresponding conversation for details." : "")
    : `委派的任务未全部完成。${details.join("、")}。` + (hasSession ? "请在对应会话中查看详情。" : "");
  return { resultKind: partial ? "partial" as const : "blocked" as const, resultReason: reason, finalMarkdown: reason };
}

/** Pause only for a fresh monitor receipt covering the outstanding goals.
 * Resuming discards the wait, never the launch. A monitor can then check
 * the same target without re-running a command or approving it for the user. */
export function mainSessionWaitBlocker(state: TurnAggregateV1, language: "zh" | "en") {
  if (state.run?.status !== "running" || state.pendingToolCalls.length || state.scheduledCommands.length ||
      state.recovery.exhausted || state.subagents.some(job => job.status === "running" || job.status === "queued")) return;
  const request = state.objective.completionRequirement;
  if (request?.kind !== "requested_operation" || request.channel !== "external" ||
      !request.mainOperations?.some(goal => goal.waitForResult)) return;
  const run = state.run.identity;
  let latest: (typeof state.events)[number] | undefined;
  for (let i = state.events.length - 1; i >= 0; i--) {
    const event = state.events[i];
    if (!("run" in event) || event.run.runId !== run.runId || event.run.attemptId !== run.attemptId) continue;
    if (event.type === "run.resumed" || event.type === "guidance.admitted") return;
    if (event.type === "tool.completed") { latest = event; break; }
  }
  if (latest?.type !== "tool.completed" || latest.status !== "succeeded" || !latest.sessionWaits?.length ||
      latest.receiptOrigin === "replayed" || !latest.evidence.some(e => e.kind === "tool") ||
      !state.events.some(e => e.type === "command.scheduled" && e.command.idempotencyKey === latest.idempotencyKey &&
        e.command.kind === "execute_tool" && e.command.payload.toolName === "monitor_workspace_sessions")) return;
  const pending = mainOperationProgress(state).filter(item => !item.confirmed && !item.result && !item.rejection);
  if (!pending.length || !pending.every(({ goal, receipt }) => goal.waitForResult && receipt &&
      latest.sessionWaits!.some(wait => sameMainSessionRun(wait, receipt)))) return;
  const sessions = pending.map(({ receipt }) => {
    const title = receipt?.title?.replace(/[`\r\n]+/gu, " ").trim();
    return (title ? "`" + title + "` " : "") + "#" + receipt!.sessionId;
  }).join(language === "zh" ? "、" : ", ");
  return {
    evidenceSequence: latest.sequence,
    reasonCode: "external_state_required" as const,
    message: language === "zh"
      ? `会话 ${sessions} 正在等待你的确认。请打开该会话处理请求，然后返回这里重新检查。`
      : `Session ${sessions} needs your input. Review the request there, then return here and recheck.`,
    options: ["recheck", "stop"] as const,
  };
}
