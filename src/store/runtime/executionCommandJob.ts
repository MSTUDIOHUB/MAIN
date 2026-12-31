import { localModelBinding } from "../../lib/localImageModels";
import { listAdmittedExternalSkillRoots } from "../../lib/agentSkills";
import { formatCommandJobReceipt, WAIT_COMMAND_JOB } from "../../lib/commandJobs";
import { cancelTurnCommandJobs, startCommandJob, waitCommandJob } from "../../lib/ipc";
import type { RuntimeV2Command, ToolPort } from "../../lib/runtime";
import { getShellToolCwd } from "../../lib/toolExecutionContract";
import { commandReceiptLimit } from "./executionCommandDiagnostics";
import { recordToolResultHistory, toolCompletionFor, withToolPresentation } from "./executionEvidence";
import { runtimeV2FullAccessOption } from "./executionFullAccess";
import { executeRuntimeV2ToolWithDeadline, type RuntimeV2ToolDeadlineBoundary } from "./executionToolDeadline";
import { runtimeV2StructuredToolOutcome } from "./executionToolOutcome";
import type { RuntimeV2ExecutionPortsInput, RuntimeV2LiveExecutionState } from "./executionTypes";

type ToolExecutionResult = Awaited<ReturnType<ToolPort["execute"]>>;

type CommandJobContext = {
  readonly input: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly args: Record<string, unknown>;
  readonly parallelReadCount: number;
  readonly admittedReadWindowChars: number | undefined;
  readonly signal: AbortSignal;
  readonly activity: (toolName: string, target: string) => {
    readonly run: RuntimeV2Command["run"];
    readonly commandKey: string;
    readonly signal: AbortSignal;
    readonly toolName: string;
    readonly target: string;
    readonly validation: boolean;
  };
  readonly deadline: (name: string) => {
    readonly lifecycleDeadlineAt: number | undefined;
    readonly now: () => number;
    readonly onTimeout: (timeoutMs: number, boundary: RuntimeV2ToolDeadlineBoundary) => void;
  };
};

export async function executeWaitCommandJob(ctx: CommandJobContext): Promise<ToolExecutionResult> {
  const { input, command, args, parallelReadCount, admittedReadWindowChars, signal, activity, deadline } = ctx;
  const toolName = WAIT_COMMAND_JOB;
  const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
  if (!jobId) {
    const message = "INVALID_WAIT_COMMAND_JOB: missing required string parameter 'job_id'.";
    recordToolResultHistory({ ports: input, command, toolName, target: toolName, status: "failed", content: message });
    return toolCompletionFor(input, command, toolName, args, toolName, message, "failed", "protocol_invalid", undefined, undefined, "invalid_command_job_input");
  }
  const action: "wait" | "cancel" = args.action === "cancel" ? "cancel" : "wait";
  const rawWait = typeof args.wait_ms === "string" ? Number(args.wait_ms.trim()) : args.wait_ms;
  const waitMs = typeof rawWait === "number" && Number.isFinite(rawWait) && rawWait > 0
    ? Math.max(1_000, Math.min(300_000, Math.floor(rawWait)))
    : 60_000;
  const rawStall = typeof args.stall_timeout_ms === "string" ? Number(args.stall_timeout_ms.trim()) : args.stall_timeout_ms;
  const stallTimeoutMs = typeof rawStall === "number" && Number.isFinite(rawStall) && rawStall > 0
    ? Math.max(5_000, Math.min(180_000, Math.floor(rawStall)))
    : 45_000;
  const owner = { sessionKey: command.run.sessionKey, turnId: command.run.turnId, runId: command.run.runId };
  const onAbort = () => {
    if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
      void cancelTurnCommandJobs(owner).catch(() => {});
    }
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const snapshot = await executeRuntimeV2ToolWithDeadline({
      toolName: WAIT_COMMAND_JOB,
      toolTimeoutMs: action === "cancel" ? 10_000 : waitMs + 5_000,
      activity: activity(WAIT_COMMAND_JOB, jobId),
      logStoreEvent: input.logStoreEvent,
      ...deadline(WAIT_COMMAND_JOB),
      task: () => waitCommandJob({ jobId, owner, waitMs, stallTimeoutMs, action }),
    });
    if (snapshot.status !== "running") {
      input.live.activeCommandJobs?.delete(jobId);
    }
    const outcome = runtimeV2StructuredToolOutcome(WAIT_COMMAND_JOB, snapshot, args);
    const formatted = formatCommandJobReceipt(snapshot, commandReceiptLimit(input, parallelReadCount, admittedReadWindowChars));
    recordToolResultHistory({ ports: input, command, toolName: WAIT_COMMAND_JOB, target: jobId, status: outcome.status, content: formatted });
    return withToolPresentation(
      toolCompletionFor(
        input, command, WAIT_COMMAND_JOB, args, jobId, formatted,
        outcome.status, outcome.failureKind, undefined, undefined, outcome.failureReasonCode,
      ),
      WAIT_COMMAND_JOB, formatted, input.context.phaseLanguage, false, null,
    );
  } catch (error) {
    signal.throwIfAborted();
    const detail = error instanceof Error ? error.message : String(error);
    if (detail.includes("COMMAND_JOB_NOT_FOUND")) {
      input.live.activeCommandJobs?.delete(jobId);
    }
    const message = `COMMAND_JOB_WAIT_FAILED: ${detail}`;
    recordToolResultHistory({ ports: input, command, toolName: WAIT_COMMAND_JOB, target: jobId, status: "failed", content: message });
    return toolCompletionFor(input, command, WAIT_COMMAND_JOB, args, jobId, message, "failed", "execution_failed", undefined, undefined, "command_job_wait_failed");
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function executeBackgroundRunCommand(
  ctx: CommandJobContext & {
    readonly target: string;
    readonly nativeRoot: string;
    readonly shellPermissionApproval?: Parameters<typeof startCommandJob>[0]["permissionApproval"];
  },
): Promise<ToolExecutionResult> {
  const { input, command, args, target, nativeRoot, shellPermissionApproval, parallelReadCount, admittedReadWindowChars, signal, activity, deadline } = ctx;
  if (command.kind === "execute_validation") {
    const message = "background: true is only supported for non-validation run_command calls; use timeout_ms up to 600000 for synchronous validation.";
    recordToolResultHistory({ ports: input, command, toolName: "run_command", target, status: "blocked", content: message });
    return toolCompletionFor(input, command, "run_command", args, target, message, "blocked", "protocol_invalid", undefined, undefined, "background_validation_not_supported");
  }
  const commandText = String(args.command || "").trim();
  const rawInitial = typeof args.initial_wait_ms === "string" ? Number(args.initial_wait_ms.trim()) : args.initial_wait_ms;
  const initialWaitMs = typeof rawInitial === "number" && Number.isFinite(rawInitial) && rawInitial > 0
    ? Math.max(500, Math.min(30_000, Math.floor(rawInitial)))
    : 5_000;
  const owner = { sessionKey: command.run.sessionKey, turnId: command.run.turnId, runId: command.run.runId };
  const fullAccessOption = runtimeV2FullAccessOption(input, command, signal);
  const extraReadRoots = typeof listAdmittedExternalSkillRoots === "function"
    ? listAdmittedExternalSkillRoots(input.context.skillCatalog)
    : [];
  const snapshot = await executeRuntimeV2ToolWithDeadline({
    toolName: "run_command",
    toolTimeoutMs: initialWaitMs + 5_000,
    activity: activity("run_command", target),
    logStoreEvent: input.logStoreEvent,
    ...deadline("run_command"),
    task: () => startCommandJob({
      command: commandText,
      localModels: localModelBinding(input.get().config),
      input: typeof args.input === "string" ? args.input : undefined,
      initialWaitMs,
      workspace: nativeRoot,
      permissionApproval: shellPermissionApproval,
      workingDirectory: getShellToolCwd(args),
      fullAccess: fullAccessOption.fullAccess?.(),
      ...(extraReadRoots.length > 0 ? { extraReadRoots } : {}),
      owner,
    }),
  });
  if (snapshot.status === "running") {
    if (input.live.activeCommandJobs) {
      input.live.activeCommandJobs.set(snapshot.jobId, { command: commandText, startedAt: input.now() });
    } else {
      (input.live as { activeCommandJobs?: Map<string, { readonly command: string; readonly startedAt: number }> }).activeCommandJobs =
        new Map([[snapshot.jobId, { command: commandText, startedAt: input.now() }]]);
    }
  }
  const outcome = runtimeV2StructuredToolOutcome("run_command", snapshot, args);
  const formatted = formatCommandJobReceipt(snapshot, commandReceiptLimit(input, parallelReadCount, admittedReadWindowChars));
  recordToolResultHistory({ ports: input, command, toolName: "run_command", target, status: outcome.status, content: formatted });
  const completion = withToolPresentation(
    toolCompletionFor(
      input, command, "run_command", args, target, formatted,
      outcome.status, outcome.failureKind, undefined, undefined, outcome.failureReasonCode,
    ),
    "run_command", formatted, input.context.phaseLanguage, false, null,
  );
  if (snapshot.status === "running" && completion.type === "tool.completed") {
    return { ...completion, effectKind: "observation" };
  }
  return completion;
}

export function cancelActiveRuntimeV2CommandJobs(
  live: Pick<RuntimeV2LiveExecutionState, "activeCommandJobs">,
  identity: {
    readonly turn: { readonly sessionKey: string; readonly turnId: string };
    readonly run: { readonly runId: string };
  },
): void {
  if (!live.activeCommandJobs?.size) return;
  live.activeCommandJobs.clear();
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    void cancelTurnCommandJobs({
      sessionKey: identity.turn.sessionKey,
      turnId: identity.turn.turnId,
      runId: identity.run.runId,
    }).catch(() => {});
  }
}
