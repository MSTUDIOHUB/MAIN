import { runUnityEditorOperation } from "../../lib/ipc";
import type { RuntimeV2Command, RuntimeV2EventDraft, TurnAggregateV1 } from "../../lib/runtime-v2";
import { csharpBaselineReceipt, useStaticCSharpCompiler, validCSharpVerdict, withDiagnosticOrigins } from "../../lib/runtime-v2/csharpCompilation";
import { UNITY_COMPILE_PROJECT_TOOL, type UnityCompilationResult } from "../../lib/runtime-v2/unityCompilation";
import { normalizeMcpWorkspace } from "../../lib/workspaceMcp";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { authorizationFor } from "./executionAuthorizationContext";
import { runtimeV2ApprovalRequiredCapabilities, runtimeV2CapabilityRestrictions } from "./executionCapabilityRestrictions";
import { executeRuntimeV2ToolWithDeadline } from "./executionToolDeadline";
import { withUnityAvailability } from "./executionUnityOfficialMcp";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

export const CSHARP_TIMEOUT_MS = 60_000;

export async function checkCSharp(
  ports: RuntimeV2ExecutionPortsInput, state: TurnAggregateV1, signal: AbortSignal, deadlineAt: number,
  targets: readonly string[], expectedVersions: Readonly<Record<string, string | null>>, baseline = false,
): Promise<UnityCompilationResult> {
  const unavailable = (message: string): UnityCompilationResult =>
    ({ status: "unavailable", source: "dotnet_roslyn", kind: "csharp", message });
  const workspace = ports.context.runWorkspace;
  const auth = authorizationFor(ports);
  // Unlike opaque run_command, this fixed native operation cannot run
  // workspace targets, launch an Editor, restore packages or contact a server.
  // The Rust adapter also checks the exact compiler permission in both roots.
  const restricted = [...runtimeV2CapabilityRestrictions(ports), ...runtimeV2ApprovalRequiredCapabilities(ports)];
  if (!workspace || normalizeMcpWorkspace(workspace) !== normalizeMcpWorkspace(state.turn.workspaceKey) ||
      !auth.capabilityRegistry.tools.run_command?.enabled || !auth.capabilityRegistry.tools.read_file?.enabled ||
      auth.policy.disabledRiskLevels.includes("shell") ||
      restricted.some(capability => capability === "command" || capability === "workspace_read")) {
    return unavailable("DOTNET_PERMISSION_REQUIRED: C# checking requires workspace read and compiler permission.");
  }
  try {
    const operationSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadlineAt - Date.now()))]);
    const output = await runUnityEditorOperation(UNITY_COMPILE_PROJECT_TOOL, {
      workspace, checkKind: "dotnet_csharp", deferClosed: true, targets, expectedVersions,
    }, operationSignal, deadlineAt) as UnityCompilationResult | null;
    operationSignal.throwIfAborted();
    if (output?.status === "not_unity_project" || output?.status === "project_fragment") return output;
    if (output?.status === "unavailable" && output.source === "dotnet_roslyn") return output;
    if (!output || !validCSharpVerdict(output, targets, expectedVersions) ||
        !baseline && targets.some(path => !(path in expectedVersions))) {
      return unavailable("DOTNET_INVALID_RECEIPT: the compiler result did not verify the current project and source versions.");
    }
    return baseline ? output : withDiagnosticOrigins(output, csharpBaselineReceipt(state)?.result);
  } catch (error) {
    signal.throwIfAborted();
    return unavailable(String(error instanceof Error ? error.message : error).slice(0, 1200));
  }
}

export async function executeCSharpBaseline(
  ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command, signal: AbortSignal,
): Promise<RuntimeV2EventDraft> {
  const state = aggregateForCurrentTurn(ports);
  const scheduled = state?.scheduledCommands.find(item => item.idempotencyKey === command.idempotencyKey);
  const targets = scheduled?.payload.targets;
  if (!state || state.run?.identity.runId !== command.run.runId || !scheduled?.payload.runtimeOwnedCSharpBaseline ||
      !Array.isArray(targets) || targets.some(path => typeof path !== "string") || !useStaticCSharpCompiler(state, targets)) {
    throw new Error("CSHARP_BASELINE_AUTHORITY_INVALID");
  }
  const target = targets.join(", ") || ".";
  const result = await executeRuntimeV2ToolWithDeadline({
    toolName: UNITY_COMPILE_PROJECT_TOOL, toolTimeoutMs: CSHARP_TIMEOUT_MS + 2_000,
    lifecycleDeadlineAt: ports.lifecycleDeadlineAt, now: ports.now,
    activity: { run: command.run, commandKey: command.idempotencyKey, signal, toolName: UNITY_COMPILE_PROJECT_TOOL, target },
    task: () => checkCSharp(ports, state, signal, Math.min(Date.now() + CSHARP_TIMEOUT_MS, ports.lifecycleDeadlineAt ?? Infinity), targets, {}, true),
  });
  signal.throwIfAborted();
  const en = ports.context.phaseLanguage === "en";
  const summary = result.status === "passed" || result.status === "failed"
    ? en ? `${result.errorCount} error(s) before editing` : `修改前有 ${result.errorCount} 个错误`
    : en ? "Baseline unavailable" : "未取得修改前基线";
  ports.logStoreEvent("runtime_v2_csharp_baseline_completed", {
    sessionKey: command.run.sessionKey, turnId: command.run.turnId, runId: command.run.runId,
    commandKey: command.idempotencyKey, status: result.status, errorCount: result.errorCount, assemblies: result.assemblies,
    reasonCode: /^(?:UNITY|DOTNET)_[A-Z_]+\b/.exec(result.message ?? "")?.[0], missingPackage: result.missingPackage,
  });
  return { type: "tool.completed", run: command.run, idempotencyKey: command.idempotencyKey,
    status: "succeeded", evidence: [], effectKind: "observation", modelContent: JSON.stringify(withUnityAvailability(ports, result, targets)),
    ...(result.status === "not_unity_project" ? {} : { presentation: {
      toolName: UNITY_COMPILE_PROJECT_TOOL, target, message: en ? ".NET C# baseline" : ".NET C# 编译基线", receiptSummary: summary,
    } }),
  };
}
