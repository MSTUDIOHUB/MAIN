import { unityValidationInvocations } from "../../lib/validationContract";
import { parseCommandJobSnapshot, WAIT_COMMAND_JOB } from "../../lib/commandJobs";
import { isUnmanagedUnityVerification, projectEditorPlayModeFilter, verifiedProjectEditorPlayModeResult, verifiedUnityValidationResult } from "../../lib/unityValidation";
import { CREATE_ARTIFACT_TOOL_NAME, isMainSelfControlToolName } from "../../lib/runtime/workspaceReadPolicy";

export function unityValidationToolTimeoutMs(toolName: string, args: Record<string, unknown>): number | undefined {
  if (toolName !== "run_command") return;
  const [invocation] = unityValidationInvocations(String(args.command || ""));
  if (invocation) return invocation.kind === "batch" ? 300_000 : (invocation.timeoutSeconds + 10) * 1_000;
}

const DESKTOP_PREREQUISITE_FAILURE_MAP: Readonly<Record<string, string>> = {
  permission_denied: "desktop_permission_denied",
  permission_required: "desktop_permission_denied",
  automation_unavailable: "desktop_unsupported_platform",
  unsupported_platform: "desktop_unsupported_platform",
  app_not_running: "desktop_app_not_running",
  desktop_launch_failed: "desktop_launch_failed",
};

export function browserEvaluateStartCwd(args: Record<string, unknown>): string | undefined {
  const raw = typeof args.start_cwd === "string" ? args.start_cwd : typeof args.startCwd === "string" ? args.startCwd : "";
  return raw.trim() || undefined;
}

export function browserEvaluateToolTimeoutMs(toolName: string, args: Record<string, unknown>): number | undefined {
  if (toolName !== "browser_evaluate") return undefined;
  const startCommand = typeof args.start_command === "string"
    ? args.start_command.trim()
    : typeof args.startCommand === "string"
      ? args.startCommand.trim()
      : "";
  const rawTimeout = typeof args.timeout_ms === "string" ? Number(args.timeout_ms.trim()) : args.timeout_ms;
  const validationMs = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.max(1_000, Math.min(180_000, Math.floor(rawTimeout)))
    : 15_000;
  if (!startCommand && validationMs <= 105_000) return undefined;
  const rawReady = typeof args.ready_timeout_ms === "string"
    ? Number(args.ready_timeout_ms.trim())
    : typeof args.readyTimeoutMs === "string"
      ? Number(args.readyTimeoutMs.trim())
      : (args.ready_timeout_ms ?? args.readyTimeoutMs);
  const readyMs = startCommand
    ? typeof rawReady === "number" && Number.isFinite(rawReady) && rawReady > 0
      ? Math.max(1_000, Math.min(60_000, Math.floor(rawReady)))
      : 20_000
    : 0;
  return Math.min(260_000, readyMs + validationMs + 15_000);
}

export function runCommandToolTimeoutMs(toolName: string, args: Record<string, unknown>): number | undefined {
  if (toolName !== "run_command") return;
  const unityTimeout = unityValidationToolTimeoutMs(toolName, args);
  if (unityTimeout !== undefined) return unityTimeout;
  const raw = typeof args.timeout_ms === "string" ? Number(args.timeout_ms.trim()) : args.timeout_ms;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return;
  return Math.max(1_000, Math.min(600_000, Math.floor(raw)));
}

/** Interpret only the native result contract owned by this tool. User file
 * content, MCP payloads and diagnostic prose do not carry execution status. */
export function runtimeV2StructuredToolOutcome(toolName: string, output: unknown, args: Record<string, unknown> = {}, authority?: unknown): {
  readonly status: "succeeded" | "failed";
  readonly failureKind?: "execution_failed" | "not_executed";
  readonly failureReasonCode?: string;
} {
  const result = output && typeof output === "object" && !Array.isArray(output)
    ? output as Record<string, unknown> : null;
  let reason: string | undefined;
  if (toolName === "inspect_images" && result?.type === "image.unavailable") {
    return { status: "failed", failureKind: "not_executed", failureReasonCode: "image_inspection_unavailable" };
  }
  if (toolName === "capture_unity_game_view" && result?.status !== "captured") reason = "unity_game_view_unavailable";
  if (toolName === "run_command") {
    const job = args.background === true ? parseCommandJobSnapshot(result) : null;
    if (job) {
      if (job.status === "running") return { status: "succeeded" };
      if (job.status === "exited") {
        return job.exitCode === 0 && job.success === true
          ? { status: "succeeded" }
          : { status: "failed", failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero" };
      }
      if (job.status === "canceled") {
        return { status: "failed", failureKind: "execution_failed", failureReasonCode: "command_canceled" };
      }
      return { status: "failed", failureKind: "execution_failed", failureReasonCode: "command_timed_out" };
    }
    if (!result) reason = "command_result_unverified";
    else if (result.timedOut === true) reason = "command_timed_out";
    else if (typeof result.exitCode === "number" && result.exitCode !== 0) reason = "command_exit_nonzero";
    else if (result.success === false) reason = "command_execution_failed";
    else if (result.exitCode !== 0) reason = "command_result_unverified";
    else {
      const command = String(args.command || "");
      const unity = unityValidationInvocations(command);
      const review = authority as { expectedTestCases?: number; expectedTestCaseNames?: readonly string[]; useProjectEditor?: true } | undefined;
      if (review?.useProjectEditor) {
        const filter = projectEditorPlayModeFilter(command);
        if (!filter || !verifiedProjectEditorPlayModeResult(filter, result, review.expectedTestCases, review.expectedTestCaseNames)) reason = "unity_validation_verdict_unverified";
      } else if (unity.length > 0 && !verifiedUnityValidationResult(unity, result, review?.expectedTestCases)) {
        reason = "unity_validation_verdict_unverified";
      } else if (unity.length === 0 && isUnmanagedUnityVerification(command)) {
        reason = "unity_validation_verdict_unverified";
      }
    }
  } else if (toolName === WAIT_COMMAND_JOB) {
    const job = parseCommandJobSnapshot(result);
    if (!job) {
      reason = "command_job_result_unverified";
    } else if (job.status === "running") {
      return { status: "succeeded" };
    } else if (job.status === "exited") {
      return job.exitCode === 0 && job.success === true
        ? { status: "succeeded" }
        : { status: "failed", failureKind: "execution_failed", failureReasonCode: "command_exit_nonzero" };
    } else if (job.status === "canceled") {
      return args.action === "cancel"
        ? { status: "succeeded" }
        : { status: "failed", failureKind: "execution_failed", failureReasonCode: "command_canceled" };
    } else {
      reason = "command_timed_out";
    }
  } else if (toolName === "browser_evaluate" && result?.ok === false) {
    const prerequisite = result.failureType;
    if (
      result.navigationCompleted === false &&
      (prerequisite === "browser_runtime_unavailable" ||
        prerequisite === "browser_service_not_ready" ||
        prerequisite === "browser_service_start_failed")
    ) {
      return { status: "failed", failureKind: "not_executed", failureReasonCode: prerequisite };
    }
    reason = "browser_execution_failed";
  } else if (toolName === "computer_use" && result?.ok === false) {
    const failureType = typeof result.failureType === "string" ? result.failureType.trim() : "";
    const mapped = DESKTOP_PREREQUISITE_FAILURE_MAP[failureType];
    const actions = Array.isArray(result.actions) ? result.actions : [];
    const interactiveActionRan = actions.some(
      (action) =>
        action &&
        typeof action === "object" &&
        (action as Record<string, unknown>).interaction === true &&
        (action as Record<string, unknown>).ok === true,
    );
    if (mapped && !interactiveActionRan) {
      return { status: "failed", failureKind: "not_executed", failureReasonCode: mapped };
    }
    reason = "desktop_execution_failed";
  } else if (toolName === CREATE_ARTIFACT_TOOL_NAME && (result?.success !== true || result.type !== "chat.artifact")) {
    reason = "chat_artifact_invalid";
  } else if (toolName === "unity_create_scene" && (result?.success !== true ||
    typeof result.version !== "string" || !/^sha256-[a-f\d]{64}$/.test(result.version))) {
    reason = "unity_scene_result_unverified";
  } else if (isMainSelfControlToolName(toolName) && (result?.ok === false || result?.success === false)) {
    reason = typeof result.errorCode === "string" && result.errorCode.trim()
      ? result.errorCode.trim().toLowerCase()
      : "self_control_tool_failed";
  }
  return reason ? { status: "failed", failureKind: "execution_failed", failureReasonCode: reason }
    : { status: "succeeded" };
}
