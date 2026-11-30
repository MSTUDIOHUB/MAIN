import { runUnityEditorOperation, type ShellPermissionApproval } from "../../lib/ipc";
import { runtimeV2EditorDiagnosticScope, type RuntimeV2PipelineConsoleSample } from "../../lib/runtime-v2/editorConsoleEvidence";
import { runtimeV2UnityPlayModeBindingForCommand } from "../../lib/runtime-v2/unityPlayMode";
import type { RuntimeV2Command } from "../../lib/runtime-v2";
import type { RuntimeV2ExecutionValidationAuthority } from "../../lib/runtime-v2/contracts";
import { normalizeMcpWorkspace } from "../../lib/workspaceMcp";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { runtimeV2StructuredToolOutcome } from "./executionToolOutcome";
import { toolCompletionFor } from "./executionEvidence";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";
import { confirmRuntimeV2BoundUnityConsole } from "./executionUnityCompilation";

export function boundRuntimeV2UnityPlayMode(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command) {
  if (!command.payload.unityPlayModeBinding) return;
  const aggregate = aggregateForCurrentTurn(ports);
  const workspace = ports.context.runWorkspace;
  if (!aggregate || !workspace || normalizeMcpWorkspace(workspace) !== normalizeMcpWorkspace(aggregate.turn.workspaceKey)) return;
  return runtimeV2UnityPlayModeBindingForCommand(aggregate, command);
}

export function rejectedUnityPlayModeBinding(ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command,
    args: Record<string, unknown>, target: string, binding: ReturnType<typeof boundRuntimeV2UnityPlayMode>) {
  if (command.payload.unityPlayModeBinding && !binding) {
    return toolCompletionFor(ports, command, "run_command", args, target, "The admitted Unity PlayMode scope changed before execution.",
      "blocked", "not_executed", undefined, undefined, "unity_playmode_scope_changed");
  }
}

export async function executeManagedUnityPlayMode(
  ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command, args: Record<string, unknown>,
  permissionApproval: ShellPermissionApproval | undefined, signal: AbortSignal, binding: ReturnType<typeof boundRuntimeV2UnityPlayMode>,
) {
  const workspace = ports.context.runWorkspace || "";
  const deadlineAt = Math.min(Date.now() + 300_000, ports.lifecycleDeadlineAt ?? Infinity);
  const authority = command.payload.validationAuthority as RuntimeV2ExecutionValidationAuthority | undefined;
  const result = await runUnityEditorOperation("unity_test_project", {
    workspace, approvedCommand: String(args.command || ""), permissionApproval,
    ...(binding ? { consoleBinding: binding.consoleBinding, expectedVersions: binding.expectedVersions } : {}),
    ...(binding?.kind === "direct_execute" ? { expectation: {
      editorVersion: binding.editorVersion, testCaseNames: authority?.expectedTestCaseNames,
      testSourcePaths: binding.testSourcePaths,
    } } : {}),
  }, signal, deadlineAt);
  if (!binding || binding.kind === "direct_execute" ||
      runtimeV2StructuredToolOutcome("run_command", result, args, authority).status !== "succeeded") return { result };
  const aggregate = aggregateForCurrentTurn(ports);
  const scope = aggregate && runtimeV2EditorDiagnosticScope(aggregate);
  if (!scope || scope.editorPid !== binding.consoleBinding.editorPid || scope.editorVersion !== binding.consoleBinding.editorVersion) return { result };
  const console = await confirmRuntimeV2BoundUnityConsole(ports, workspace, scope, Date.now(), deadlineAt, signal, true);
  return { result, console };
}

export function unityPlayModeConsoleFailure(sample: RuntimeV2PipelineConsoleSample | undefined) {
  if (!sample) return { reason: "unity_playmode_console_unavailable", kind: "not_executed" as const,
    message: "The PlayMode tests passed. A fresh Console sample from the bound Editor was unavailable after execution." };
  if (sample.errors || sample.compilationFailed) return { reason: "unity_playmode_console_errors", kind: "execution_failed" as const,
    message: `The PlayMode tests passed, but the bound Editor reported ${sample.errors} live Console errors after execution. Read the current Console and repair the remaining errors.` };
}

export function unityPlayModePrerequisiteFailureReason(error: string): string | undefined {
  switch (error.match(/^[A-Z_]+\b/)?.[0]) {
    case "UNITY_PROJECT_LOCKED": return "unity_playmode_project_locked";
    case "UNITY_PLAYMODE_BUSY": return "unity_playmode_busy";
    case "UNITY_PLAYMODE_CASES_UNAVAILABLE": return "unity_playmode_cases_unavailable";
    case "UNITY_PLAYMODE_GRAPHICS_UNAVAILABLE": return "unity_playmode_graphics_unavailable";
    case "UNITY_PLAYMODE_REPORT_UNAVAILABLE": return "unity_playmode_report_unavailable";
    case "UNITY_PLAYMODE_TIMEOUT":
    case "UNITY_OPERATION_TIMEOUT":
    case "UNITY_COMMAND_TIMEOUT":
    case "RUNTIME_V2_TOOL_TIMEOUT": return "unity_playmode_timeout";
    case "UNITY_PROJECT_VERSION_CHANGED":
    case "UNITY_CHECK_TARGET_UNAVAILABLE":
    case "UNITY_CHECK_TARGET_CHANGED": return "unity_playmode_workspace_changed";
    case "UNITY_PROJECT_VERSION_INVALID":
    case "UNITY_PROJECT_REQUIRED": return "unity_playmode_project_unavailable";
    case "UNITY_EDITOR_INSTANCE_CHANGED":
    case "UNITY_EDITOR_VERSION_UNAVAILABLE":
    case "UNITY_COMPILE_VERDICT_UNAVAILABLE":
    case "UNITY_CLI_UNAVAILABLE":
    case "UNITY_EDITOR_NOT_READY":
    case "UNITY_EDITOR_UNREACHABLE": return "unity_playmode_editor_unavailable";
  }
}
