import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { RuntimeV2LifecycleDeadlineError, type RuntimeV2Command } from "../../lib/runtime";
import { beginCapsuleToolActivity } from "../../lib/capsuleLiveActivity";
import { RUNTIME_V2_SOURCE_READ_TOOL_NAMES } from "../../lib/runtime/workspaceReadPolicy";
import { withRuntimeV2HardDeadline } from "./hardDeadline";
import type { ShellPermissionWatch } from "../../lib/systemPermission";
import { commandPermissionWait } from "./commandPermissionWait";

export const RUNTIME_V2_SOURCE_TOOL_TIMEOUT_MS = 45_000;
export const RUNTIME_V2_VALIDATION_TOOL_TIMEOUT_MS = 120_000;

const RUNTIME_V2_BOUNDED_VALIDATION_TOOLS = new Set([
  "run_command",
  "browser_evaluate",
  "computer_use",
]);

export type RuntimeV2ToolDeadlineBoundary = "tool" | "lifecycle";

export function runtimeV2ToolDeadlineMs(toolName: string): number | null {
  if (toolName === "unity_create_scene") return 180_000;
  if (RUNTIME_V2_SOURCE_READ_TOOL_NAMES.has(toolName)) {
    return RUNTIME_V2_SOURCE_TOOL_TIMEOUT_MS;
  }
  return RUNTIME_V2_BOUNDED_VALIDATION_TOOLS.has(toolName)
    ? RUNTIME_V2_VALIDATION_TOOL_TIMEOUT_MS
    : null;
}

export async function executeRuntimeV2ToolWithDeadline<T>(input: {
  readonly toolName: string;
  /** The wall-clock cutoff for native work includes time spent waiting for IPC and locks. */
  readonly task: (deadlineUnixMs?: number, permissionWatch?: ShellPermissionWatch,
    imageProgress?: (step: number, total: number) => void) => Promise<T>;
  readonly activity?: Parameters<typeof beginCapsuleToolActivity>[0];
  readonly logStoreEvent?: RuntimeV2ExecutionPortsInput["logStoreEvent"];
  readonly onPermissionWait?: (elapsedMs: number) => void;
  readonly lifecycleDeadlineAt?: number;
  readonly toolTimeoutMs?: number;
  readonly now?: () => number;
  readonly onTimeout?: (
    timeoutMs: number,
    boundary: RuntimeV2ToolDeadlineBoundary,
  ) => void;
}): Promise<T> {
  const now = input.now || Date.now;
  const configuredTimeoutMs = input.toolTimeoutMs ?? runtimeV2ToolDeadlineMs(input.toolName);
  const lifecycleRemainingMs = input.lifecycleDeadlineAt === undefined
    ? null
    : input.lifecycleDeadlineAt - now();
  if (lifecycleRemainingMs !== null && lifecycleRemainingMs <= 0) {
    input.onTimeout?.(0, "lifecycle");
    throw new RuntimeV2LifecycleDeadlineError();
  }
  let lifecycleOwnsDeadline =
    lifecycleRemainingMs !== null &&
    (
      configuredTimeoutMs === null ||
      lifecycleRemainingMs <= configuredTimeoutMs
    );
  const timeoutMs = Math.max(1, Math.min(lifecycleRemainingMs ?? Infinity, configuredTimeoutMs ?? Infinity));
  let timedOut = false;
  let finishActivity: ReturnType<typeof beginCapsuleToolActivity> | undefined;
  let permission: ReturnType<typeof commandPermissionWait> | undefined;
  const activity = input.activity;
  const start = Date.now();
  const lifecycleEnd = lifecycleRemainingMs === null ? undefined : start + Math.floor(lifecycleRemainingMs);
  const task = (deadlineUnixMs?: number) => {
    if (activity) {
      activity.signal.throwIfAborted();
      finishActivity = beginCapsuleToolActivity(activity);
      if (input.toolName === "run_command") {
        permission = commandPermissionWait(activity, finishActivity, lifecycleEnd, input.logStoreEvent);
      }
    }
    return input.task(deadlineUnixMs, permission?.watch, finishActivity?.imageProgress);
  };
  try {
    if (!configuredTimeoutMs && lifecycleRemainingMs === null) {
      return await task();
    }
    const deadlineUnixMs = start + Math.floor(timeoutMs);
    return await withRuntimeV2HardDeadline({
      timeoutMs,
      remainingAfterPermissionWait: () => {
        const pause = permission?.elapsedPause();
        if (!pause || permission?.watch.signal.aborted) return 0;
        const end = deadlineUnixMs + pause;
        lifecycleOwnsDeadline = lifecycleEnd !== undefined && lifecycleEnd <= end;
        return Math.min(4_000, Math.min(lifecycleEnd ?? Infinity, end) - Date.now());
      },
      timeoutError: `RUNTIME_V2_TOOL_TIMEOUT:${input.toolName}`,
      onTimeout: () => {
        timedOut = true;
        permission?.cancel();
        input.onTimeout?.(
          timeoutMs,
          lifecycleOwnsDeadline ? "lifecycle" : "tool",
        );
      },
      task: () => task(deadlineUnixMs),
    });
  } catch (error) {
    if (timedOut && lifecycleOwnsDeadline) {
      throw new RuntimeV2LifecycleDeadlineError();
    }
    throw error;
  } finally {
    permission?.close();
    finishActivity?.();
    const paused = permission?.elapsedPause();
    if (paused) input.onPermissionWait?.(paused);
  }
}

export function logRuntimeV2ToolDeadline(input: {
  readonly ports: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly target: string | null;
  readonly timeoutMs: number;
  readonly boundary: RuntimeV2ToolDeadlineBoundary;
}): void {
  input.ports.logStoreEvent(
    input.boundary === "lifecycle"
      ? "runtime_v2_lifecycle_deadline_reached"
      : "runtime_v2_tool_deadline_exceeded",
    {
      turnId: input.command.run.turnId,
      runId: input.command.run.runId,
      commandKind: input.command.kind,
      toolName: input.toolName,
      target: /^(?:run_command|knowledge_search|web_search|web_fetch)$/.test(input.toolName) ? null : input.target,
      timeoutMs: input.timeoutMs,
      lifecycleDeadlineAt: input.boundary === "lifecycle"
        ? input.ports.lifecycleDeadlineAt
        : null,
    },
  );
}
