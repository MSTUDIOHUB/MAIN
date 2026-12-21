import {
  COMMAND_DETAIL_TTL_MS, diagnosticPreview, diagnosticRequest, diagnosticWindow, READ_COMMAND_OUTPUT,
  type CommandDiagnostic, type CommandDiagnosticOwner, type CommandStreams,
} from "../../lib/commandDiagnostics";
import { readCommandDiagnostic, storeCommandDiagnostic } from "../../lib/ipc";
import { sha256Hex } from "../../lib/sha256";
import type { RuntimeV2Command, RuntimeV2EventDraft, TurnAggregateV1 } from "../../lib/runtime-v2";
import { runtimeV2FullAccess } from "./executionFullAccess";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { parseResultRecord, recordToolResultHistory } from "./executionEvidence";
import type { RuntimeV2ExecutionPortsInput, RuntimeV2LiveExecutionState } from "./executionTypes";

// Never attach temporary streams to a snapshot, debug event or model message.
// A new live runner (including a copied session) cannot address the old map.
type Temporary = { body: CommandStreams; expiresAt: number; chars: number };
const temporary = new WeakMap<RuntimeV2LiveExecutionState, Map<string, Temporary>>();

function remember(live: RuntimeV2LiveExecutionState, id: string, body: CommandStreams, expiresAt: number) {
  const records = temporary.get(live) ?? new Map<string, Temporary>();
  const chars = body.stdout.length + body.stderr.length;
  const now = Date.now();
  let used = chars;
  for (const [key, entry] of [...records].reverse()) {
    if (entry.expiresAt <= now || used + entry.chars > 4 * 1024 * 1024) records.delete(key);
    else used += entry.chars;
  }
  if (chars > 4 * 1024 * 1024) return false;
  records.set(id, { body, expiresAt, chars });
  temporary.set(live, records);
  return true;
}

function task(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command, aggregate: TurnAggregateV1 | null) {
  const { run } = command;
  const { context } = ports;
  const state = ports.get();
  const current = aggregate?.run?.identity;
  if (!aggregate || aggregate.terminalOutcome || !current || current.parentRunId || run.parentRunId ||
      !(aggregate.strategy === "execute" || aggregate.workPlan?.status === "approved") ||
      current.runId !== run.runId || current.attemptId !== run.attemptId ||
      !context.runWorkspace || state.currentWorkspace !== context.runWorkspace ||
      !context.runSessionId || state.currentSessionId !== context.runSessionId ||
      context.runSessionKey !== run.sessionKey || context.runSessionEpoch !== run.sessionEpoch ||
      context.turnId !== run.turnId || aggregate.turn.turnId !== run.turnId ||
      aggregate.turn.workspaceKey !== context.runWorkspace || aggregate.turn.sessionEpoch !== run.sessionEpoch ||
      aggregate.turn.sessionKey !== run.sessionKey || context.abortCtrl?.signal.aborted) return null;
  const session = state.sessionsByWorkspace?.[context.runScopeKey]?.find((item: { id: number }) => item.id === context.runSessionId);
  const disabled = state.config?.toolPermissionPolicy?.disabledRiskLevels;
  if (!session || session.planLifecycleEpoch !== run.sessionEpoch || disabled?.includes("read_only") || disabled?.includes("shell") ||
      aggregate.objective?.capabilityRestrictions?.some(item => item === "workspace_read" || item === "command")) return null;
  return {
    workspace: context.runWorkspace,
    sessionId: String(context.runSessionId),
    persistent: state.config?.sessionRecordingEnabled === true && session.recordingDisabled !== true &&
      session.storageStatus !== "temporary" && session.storageStatus !== "error",
    fullAccess: runtimeV2FullAccess(ports, command),
  };
}

function ownerFor(sessionId: string, run: RuntimeV2Command["run"], commandKey: string,
  diagnostic: CommandDiagnostic): CommandDiagnosticOwner {
  return { sessionId, sessionEpoch: run.sessionEpoch, turnId: run.turnId, runId: run.runId,
    attemptId: run.attemptId, commandKey, resultId: diagnostic.id, requiresFullAccess: diagnostic.requiresFullAccess };
}

function lookup(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command, aggregate: TurnAggregateV1 | null, id?: string) {
  if (!aggregate?.events.some(e => (e.type === "tool.completed" || e.type === "validation.completed") && e.diagnostic)) return null;
  const scope = task(ports, command, aggregate);
  if (!scope) return null;
  for (const event of aggregate.events) {
    if (event.type !== "tool.completed" && event.type !== "validation.completed") continue;
    const ref = event.diagnostic;
    if (!ref || (id !== undefined && ref.id !== id) || ref.expiresAt <= Date.now() ||
        (event.type === "tool.completed" ? event.status !== "failed" : event.passed) ||
        event.run.runId !== command.run.runId || event.run.attemptId !== command.run.attemptId ||
        event.run.sessionKey !== command.run.sessionKey || event.run.sessionEpoch !== command.run.sessionEpoch ||
        event.run.turnId !== command.run.turnId || event.run.parentRunId ||
        (ref.requiresFullAccess && !scope.fullAccess) ||
        (ref.persistent ? !scope.persistent : !temporary.get(ports.live)?.has(ref.id))) continue;
    return { ref, scope, owner: ownerFor(scope.sessionId, event.run, event.idempotencyKey, ref) };
  }
  return null;
}

export function hasCommandDiagnostics(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command, aggregate: TurnAggregateV1 | null) {
  return !!lookup(ports, command, aggregate);
}

export function commandReceiptLimit(ports: RuntimeV2ExecutionPortsInput, parallel: number, admitted?: number) {
  const share = Math.floor((ports.context.runtimeContextBudget?.readWindowChars ?? 12_000) / Math.max(1, parallel));
  return Math.max(1, Math.min(4096, share, admitted && admitted > 0 ? admitted : Infinity));
}

export async function captureCommandFailure(
  ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command, output: unknown, limit: number, signal: AbortSignal,
) {
  const value = parseResultRecord(output);
  if (!value || typeof value.exitCode !== "number" || typeof value.stdout !== "string" || typeof value.stderr !== "string" ||
      (value.exitCode === 0 && value.timedOut !== true)) return null;
  const body = { stdout: value.stdout, stderr: value.stderr };
  const flags = { stdoutTruncated: value.stdoutTruncated === true, stderrTruncated: value.stderrTruncated === true };
  if (!flags.stdoutTruncated && !flags.stderrTruncated && body.stdout.length + body.stderr.length + 48 <= limit) return null;
  const result = { ...body, ...flags, exitCode: value.exitCode, timedOut: value.timedOut === true };
  const preview = (ref?: CommandDiagnostic) => ({ diagnostic: ref, content: diagnosticPreview(result, limit, ref) });
  const scope = task(ports, command, aggregateForCurrentTurn(ports));
  if (!scope || limit < 192 || signal.aborted || (!body.stdout && !body.stderr) ||
      (ports.context.fullAccess && !scope.fullAccess) || !globalThis.crypto?.randomUUID) return preview();
  const ref: CommandDiagnostic = {
    id: crypto.randomUUID(), expiresAt: Date.now() + COMMAND_DETAIL_TTL_MS, requiresFullAccess: scope.fullAccess,
    persistent: scope.persistent, ...flags,
  };
  if (scope.persistent) {
    try {
      await storeCommandDiagnostic(scope.workspace, ownerFor(scope.sessionId, command.run, command.idempotencyKey, ref), body);
      return preview(ref);
    } catch {
      // Failure of the optional cache cannot reverse a real exit status.
      ports.logStoreEvent("runtime_v2_command_detail_unavailable", { turnId: command.run.turnId, reason: "storage" });
    }
  }
  return !signal.aborted && remember(ports.live, ref.id, body, ref.expiresAt)
    ? preview({ ...ref, persistent: false }) : preview();
}

export async function executeCommandLookup(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command,
  args: Record<string, unknown>, limit: number, signal: AbortSignal): Promise<RuntimeV2EventDraft> {
  const request = diagnosticRequest(args);
  const find = () => request && lookup(ports, command, aggregateForCurrentTurn(ports), request.id);
  const match = find();
  let page: ReturnType<typeof diagnosticWindow> = null;
  if (match && request) {
    const { ref, owner, scope } = match;
    try {
      signal.throwIfAborted();
      const text = ref.persistent
        ? await readCommandDiagnostic(scope.workspace, owner, request.stream, scope.fullAccess)
        : temporary.get(ports.live)?.get(ref.id)?.body[request.stream];
      if (typeof text === "string" && find()) page = diagnosticWindow(text, request, ref[request.stream === "stdout" ? "stdoutTruncated" : "stderrTruncated"], limit);
    } catch { /* Missing, expired and foreign details are indistinguishable. */ }
  }
  signal.throwIfAborted();
  const content = page?.content ?? "Command details unavailable for this request. Use the existing failure preview.".slice(0, limit);
  const status = page ? "succeeded" : "failed";
  recordToolResultHistory({ ports, command, toolName: READ_COMMAND_OUTPUT, target: READ_COMMAND_OUTPUT, status, content });
  return {
    type: "tool.completed", run: command.run, idempotencyKey: command.idempotencyKey, status,
    presentation: { toolName: READ_COMMAND_OUTPUT, target: READ_COMMAND_OUTPUT, message: content },
    ...(page?.excerpt ? { diagnosticVersion: sha256Hex(page.excerpt) } : {}),
    ...(!page ? { failureKind: "execution_failed" as const, failureReasonCode: "command_detail_unavailable" } : {}),
    effectKind: "observation", evidence: [],
  };
}
