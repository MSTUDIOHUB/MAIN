import { compactDebugString } from "../../lib/debugLog";
import { isRuntimeV2LifecycleDeadlineError, type RuntimeV2Command, type ToolPort } from "../../lib/runtime-v2";
import { RUNTIME_V2_SOURCE_READ_TOOL_NAMES, UNITY_CLI_CONSOLE_TOOL, UNITY_OFFICIAL_MCP_CONSOLE_TOOL } from "../../lib/runtime-v2/workspaceReadPolicy";
import { WorkspaceMutationSourceMismatch } from "../../lib/workspaceMutationPreflight";
import { classifyWorkspaceReadFailure, describeWorkspaceToolFailure, readFailureReasonCode } from "../../lib/workspaceToolFailure";
import { attachRuntimeV2WorkspaceObservations } from "./executionEffectEvidence";
import { recordToolResultHistory, toolCompletionFor } from "./executionEvidence";
import { MUTATION_SOURCE_CHANGED_REASON, runtimeV2MutationSourceRefreshInstruction } from "./executionMutationRejection";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { recoverRuntimeV2UnityConsole } from "./executionUnityOfficialMcp";
import { type boundRuntimeV2UnityPlayMode, unityPlayModePrerequisiteFailureReason } from "./executionUnityPlayMode";
import {
  isTrustedValidationPreflightRejection,
  TRUSTED_VALIDATION_PREFLIGHT_GUIDANCE,
  TRUSTED_VALIDATION_PREFLIGHT_REASON,
} from "./executionValidationCommand";

type ToolExecutionResult = Awaited<ReturnType<ToolPort["execute"]>>;

export async function handleRuntimeV2ToolExecutionFailure(ctx: {
  readonly input: RuntimeV2ExecutionPortsInput;
  readonly command: RuntimeV2Command;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
  readonly failureContextTarget: string;
  readonly playMode: ReturnType<typeof boundRuntimeV2UnityPlayMode>;
  readonly signal: AbortSignal;
  readonly error: unknown;
}): Promise<ToolExecutionResult> {
  const { input, command, toolName, args, target, failureContextTarget, playMode, signal, error } = ctx;
  signal.throwIfAborted();
  if (isRuntimeV2LifecycleDeadlineError(error)) throw error;
  const rawErr = error instanceof Error ? error.message : String(error);
  const expiredBeforeLaunch = toolName === "run_command" && rawErr.startsWith("RUN_COMMAND_NOT_STARTED:");
  const rejectedBeforeLaunch = toolName === "run_command" && isTrustedValidationPreflightRejection(rawErr);
  const rejectedBeforeValidation = command.kind === "execute_validation" && rejectedBeforeLaunch;
  const consoleFallback = (toolName === UNITY_OFFICIAL_MCP_CONSOLE_TOOL || toolName === UNITY_CLI_CONSOLE_TOOL) && !Object.keys(args).length
    ? await recoverRuntimeV2UnityConsole(input, toolName, rawErr, signal) : undefined;
  signal.throwIfAborted();
  const sourceMismatch = error instanceof WorkspaceMutationSourceMismatch ? error : null;
  const isReadTool = RUNTIME_V2_SOURCE_READ_TOOL_NAMES.has(toolName) || /^(?:list_directory|glob_search|grep_search|get_file_outline|get_project_skeleton)$/.test(toolName);
  const classified = isReadTool ? classifyWorkspaceReadFailure(rawErr) : undefined;
  const described = classified ? describeWorkspaceToolFailure(classified.code, input.context.phaseLanguage) : undefined;
  const failureTarget = sourceMismatch?.target || failureContextTarget;
  const playModeUnavailable = playMode && unityPlayModePrerequisiteFailureReason(rawErr);
  const blocked = rejectedBeforeLaunch || expiredBeforeLaunch;
  const failureReasonCode = expiredBeforeLaunch ? "command_expired_before_launch"
    : rejectedBeforeLaunch ? TRUSTED_VALIDATION_PREFLIGHT_REASON
    : playModeUnavailable ? playMode.kind === "direct_execute" ? playModeUnavailable : "unity_playmode_prerequisite_unavailable"
    : sourceMismatch ? MUTATION_SOURCE_CHANGED_REASON : classified?.code ?? readFailureReasonCode(error);
  const failureContent = expiredBeforeLaunch ? `TOOL_NOT_EXECUTED: ${rawErr}`
    : rejectedBeforeValidation ? `TOOL_NOT_EXECUTED: ${TRUSTED_VALIDATION_PREFLIGHT_GUIDANCE}`
    : rejectedBeforeLaunch ? `TOOL_NOT_EXECUTED: ${rawErr}` : sourceMismatch
    ? `MUTATION_SOURCE_CHANGED: ${rawErr} The edit was rejected before writing.\n${runtimeV2MutationSourceRefreshInstruction(sourceMismatch)}`
    : classified ? `TOOL_ERROR: [code=${classified.code}] ${rawErr}${described?.modelHint ? ` (${described.modelHint})` : ""}`
      : `TOOL_ERROR: ${rawErr}${consoleFallback ? `\nThe Editor Console is available through ${consoleFallback}.` : ""}`;
  recordToolResultHistory({ ports: input, command, toolName, target: failureTarget, status: "failed", content: failureContent });
  input.logStoreEvent("runtime_v2_tool_execution_failed", {
    turnId: command.run.turnId, runId: command.run.runId, commandKind: command.kind, toolName, commandKey: command.idempotencyKey,
    sessionKey: command.run.sessionKey, target: /^(?:run_command|run_isolated_test|knowledge_search|web_search|web_fetch)$/.test(toolName) ? null : target || null,
    errorType: error instanceof Error ? error.name : typeof error, errorMessage: compactDebugString(rawErr, 320), ...(failureReasonCode ? { failureReasonCode } : {}),
  });
  return attachRuntimeV2WorkspaceObservations(input, command, toolCompletionFor(
    input, command, toolName, args, failureTarget, failureContent,
    blocked ? "blocked" : "failed",
    rejectedBeforeLaunch || playModeUnavailable || (expiredBeforeLaunch && command.kind === "execute_validation") ? "not_executed"
      : sourceMismatch ? "source_mismatch" : classified?.failureKind || "execution_failed",
    undefined, undefined, failureReasonCode,
  ));
}
