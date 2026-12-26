import { managedCaller } from "../managedSessionControl";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import {
  MAIN_CONTROL_CATALOG, MAIN_CONTROL_TOOLS, MAIN_OPERATIONS, MANAGED_SESSION_OPERATIONS,
  mainControlValid, mainOperationReceipt, matchesMainGoal, type MainResultReceipt, type MainSessionRun,
} from "../../lib/mainOperations";
import type { RuntimeV2NormalizedToolCall } from "../../lib/runtime-v2/contracts";
import type { TurnAggregateV1 } from "../../lib/runtime-v2/aggregate";
import { mainMonitorTargets, mainOperationProgress } from "../../lib/runtime-v2/mainOperationProgress";
import { MAIN_SELF_CONTROL_WRITE_TOOL_NAMES, supportsMainOperation } from "../../lib/runtime-v2/workspaceReadPolicy";
import { parseResultRecord } from "./executionEvidence";

/** Bind the task before computing identity, permissions or any review card.
 * A scoped launch selects the destination only. Neither a rephrased prompt
 * nor a fabricated tool argument may substitute a different assignment. */
export function bindMainLaunch(state: TurnAggregateV1 | null, call: RuntimeV2NormalizedToolCall) {
  if (call.name !== "create_workspace_session" && call.name !== "send_workspace_session_message") return call;
  const request = state?.objective.completionRequirement;
  const goals = request?.kind === "requested_operation" && request.channel === "external" ? request.mainOperations : undefined;
  if (!goals?.length) return call;
  const index = call.arguments.request_index ?? (goals.length === 1 ? 0 : undefined);
  const goal = typeof index === "number" && Number.isSafeInteger(index) ? goals[index] : undefined;
  if (goal?.operation !== call.name || !goal.mode) return call;
  return { ...call, arguments: { ...call.arguments, prompt: goal.excerpt, mode: call.arguments.mode ?? goal.mode } };
}

/** Match an exact, unconsumed action in this attempt. The model may retry
 * a rejected call or query an existing dispatch, but cannot repeat its effect. */
export function mainToolPolicy(state: TurnAggregateV1 | null, name: string,
    args: Record<string, unknown>, source: string, ports?: RuntimeV2ExecutionPortsInput): { denial?: string; review?: boolean } {
  if (source === "built_in" && MAIN_SELF_CONTROL_WRITE_TOOL_NAMES.has(name) && ports?.context.runSessionKey &&
      managedCaller(ports.get(), ports.context.runSessionKey, ports.context.turnId)) {
    return { denial: "MANAGED_CHILD: the parent owns MAIN controls and session dispatch." };
  }
  const request = state?.objective.completionRequirement;
  const goals = request?.kind === "requested_operation" && request.channel === "external" ? request.mainOperations : undefined;
  const control = MAIN_CONTROL_TOOLS.get(name);
  if (control && ("operation" in args || !mainControlValid({ ...args, operation: control }))) {
    return { denial: "Unsupported MAIN operation or arguments. Check the operation schema." };
  }
  if (!goals?.length) return { review: !!control || MANAGED_SESSION_OPERATIONS.some(item => item === name) };
  const progress = state ? mainOperationProgress(state) : [];
  const launched = progress.some(item => item.receipt?.runId);
  if (source !== "built_in" || !supportsMainOperation(goals, name, launched)) {
    return { denial: "MAIN_OPERATION_MISMATCH: use the requested MAIN tool. Do not execute delegated work in the caller." };
  }
  if (name === "monitor_workspace_sessions") {
    const scope = mainMonitorTargets(progress, args.session_ids);
    if (scope && !scope.ok) return { denial: scope.errorCode + ": " + scope.message };
  }
  const operation = control ?? name;
  if (MAIN_OPERATIONS.some(item => item === operation)) {
    const index = args.request_index ?? (goals.length === 1 ? 0 : undefined);
    const goal = typeof index === "number" && Number.isSafeInteger(index) ? goals[index] : undefined;
    if (!goal || !matchesMainGoal(goal, operation, args.session_id, args.mode ?? "analyze") ||
        (goal.activate !== undefined && args.activate !== undefined && goal.activate !== args.activate)) {
      return { denial: "MAIN_OPERATION_MISMATCH: supply the requested operation, mode, target and request_index." };
    }
    if (goal.mode && args.prompt !== goal.excerpt) {
      return { denial: "MAIN_OPERATION_MISMATCH: the task must match the bound assignment." };
    }
    if (typeof index === "number" && progress[index]?.receipt) {
      return { denial: "MAIN_OPERATION_ALREADY_APPLIED: use the existing receipt and monitor its run if requested." };
    }
  }
  return { review: !!control && MAIN_CONTROL_CATALOG[control].review };
}

/** Only called after a successful, authorized built-in host action. */
export function mainToolReceipts(name: string, args: Readonly<Record<string, unknown>>, output: unknown) {
  const mainOperation = mainOperationReceipt(name, args, output);
  if (mainOperation) return { mainOperation };
  if (name !== "monitor_workspace_sessions") return {};
  const rows = parseResultRecord(output)?.sessions;
  const sessionResults: MainResultReceipt[] = [];
  const sessionWaits: MainSessionRun[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!Number.isSafeInteger(row?.sessionId) || row.sessionId <= 0 || ![row.sessionEpoch, row.turnId, row.runId, row.attemptId]
        .every(value => typeof value === "string" && value)) continue;
    const { sessionId, sessionEpoch, turnId, runId, attemptId, resultKind } = row;
    const run = { sessionId, sessionEpoch, turnId, runId, attemptId };
    if (row.status === "awaiting_approval") sessionWaits.push(run);
    else if ((row.status === "idle" || row.status === "error") &&
        ["success", "partial", "blocked", "error", "canceled"].includes(resultKind)) sessionResults.push({ ...run, resultKind });
  }
  return { ...(sessionResults.length && { sessionResults }), ...(sessionWaits.length && { sessionWaits }) };
}
