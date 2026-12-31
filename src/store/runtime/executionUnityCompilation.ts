import { runUnityEditorOperation } from "../../lib/ipc";
import { executeTool } from "../../lib/toolExecutor";
import { deriveRuntimeV2PlanExecutionFrontier, type RuntimeV2Command, type RuntimeV2EventDraft } from "../../lib/runtime";
import { deriveUnityCompilation, deriveUnityShaderImport, runtimeV2PipelineCompilerBaseline, unityCheckTargetInProject, unityCompilationMessage, unityCompilationTarget, unityEditorCheckSourceSummary, unityShaderImportTarget, UNITY_COMPILE_PROJECT_TOOL, type UnityCompilationResult } from "../../lib/runtime/unityCompilation";
import { freshRuntimeV2PipelineConsoleSample, runtimeV2EditorConsoleEvidence, runtimeV2EditorDiagnosticScope, sameRuntimeV2ConsoleEditor, type RuntimeV2EditorConsoleEvidence } from "../../lib/runtime/editorConsoleEvidence";
import { UNITY_CLI_CONSOLE_TOOL, UNITY_OFFICIAL_MCP_CONSOLE_TOOL } from "../../lib/runtime/workspaceReadPolicy";
import { workspaceUnityCliConsoleBinding, workspaceUnityOfficialConsoleBinding } from "../../lib/workspaceMcp";
import { useStaticCSharpCompiler } from "../../lib/runtime/csharpCompilation";
import { checkCSharp, CSHARP_TIMEOUT_MS } from "./executionCSharpCompilation";
import { aggregateForCurrentTurn } from "./executionAggregate";
import { authorizeToolForCurrentTurn } from "./executionAuthorization";
import { assertRuntimeV2McpDispatchAllowed, authorizationFor, runtimeV2ToolApprovalCapability, runtimeV2ToolCapabilityRestriction, runtimeV2ToolRiskForCall } from "./executionAuthorizationContext";
import { parseResultRecord } from "./executionEvidence";
import { executeRuntimeV2ToolWithDeadline } from "./executionToolDeadline";
import { observeBoundUnityMcpDiagnostics } from "./executionUnityMcpDiagnostics";
import { runtimeV2WorkspaceMcpSnapshot, withUnityAvailability } from "./executionUnityOfficialMcp";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

export const UNITY_COMPILE_TIMEOUT_MS = 145_000;

export async function confirmRuntimeV2BoundUnityConsole(
  ports: RuntimeV2ExecutionPortsInput,
  workspace: string,
  scope: RuntimeV2EditorConsoleEvidence,
  startedAt: number,
  deadlineAt: number,
  signal: AbortSignal,
  retryStaleSample = false,
) {
  const snapshot = runtimeV2WorkspaceMcpSnapshot(ports);
  const cli = workspaceUnityCliConsoleBinding(snapshot, workspace, {});
  const binding = cli || (ports.get().config.unityOfficialMcpEnabled && workspaceUnityOfficialConsoleBinding(snapshot));
  const toolName = cli ? UNITY_CLI_CONSOLE_TOOL : UNITY_OFFICIAL_MCP_CONSOLE_TOOL;
  if (!binding || !sameRuntimeV2ConsoleEditor(scope, binding) || runtimeV2ToolApprovalCapability(ports, toolName, {})) return;
  const remainingMs = Math.min(7_000, deadlineAt - Date.now());
  if (remainingMs <= 0) return;
  const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(remainingMs)]);
  if (probeSignal.aborted) return;
  try {
    if (!(await authorizeToolForCurrentTurn(ports, toolName, {})).allowed) return;
    const probe = async () => {
      const output = await executeTool(toolName, {}, workspace, ports.context.runSessionKey, {
        toolCatalog: authorizationFor(ports).toolCatalog,
        workspaceMcpSnapshot: snapshot,
        unityConsoleSignal: probeSignal,
        isUnityOfficialMcpEnabled: () => ports.get().config.unityOfficialMcpEnabled === true,
        assertMcpDispatchAllowed: ({ serverUrl, toolName: mcpToolName, entry }) => {
          const liveState = ports.get();
          const liveAuth = authorizationFor(ports);
          const riskContext = {
            workspace,
            workspaceMcpSnapshot: snapshot,
            approvedLocalFileReadPaths: liveState.approvedLocalFileReadPaths,
          };
          const risk =
            (entry ? runtimeV2ToolRiskForCall(liveAuth, entry.exposedName, {}, riskContext) : null) ??
            runtimeV2ToolRiskForCall(liveAuth, toolName, {}, riskContext) ??
            null;
          assertRuntimeV2McpDispatchAllowed({
            state: liveState,
            authorization: liveAuth,
            serverUrl,
            toolName: mcpToolName,
            entry,
            risk,
            signal: probeSignal,
            workspaceMcpSnapshot: snapshot,
          });
        },
        skipSessionToolUnlock: true,
      });
      probeSignal.throwIfAborted();
      const evidence = runtimeV2EditorConsoleEvidence({ workspace, binding, args: {}, result: parseResultRecord(output) });
      if (!evidence || !sameRuntimeV2ConsoleEditor(scope, evidence)) return;
      return freshRuntimeV2PipelineConsoleSample(evidence.pipeline?.live);
    };
    let sample = await probe();
    if (sample && sample.sampledAt < startedAt && retryStaleSample && !probeSignal.aborted) sample = await probe();
    if (sample && sample.sampledAt >= startedAt) {
      ports.logStoreEvent("runtime_v2_unity_console_confirmed", {
        sessionKey: ports.context.runSessionKey, turnId: ports.context.turnId, toolName,
      });
      return sample;
    }
  } catch {
    signal.throwIfAborted();
  }
}

export async function executeUnityCompilation(
  ports: RuntimeV2ExecutionPortsInput, command: RuntimeV2Command, signal: AbortSignal,
): Promise<RuntimeV2EventDraft> {
  const aggregate = aggregateForCurrentTurn(ports);
  const kind = command.payload.editorCheckKind ?? "csharp";
  const shader = kind === "shader_import";
  const boundary = shader ? deriveUnityShaderImport(aggregate) : deriveUnityCompilation(aggregate);
  const resolveTarget = shader ? unityShaderImportTarget : unityCompilationTarget;
  const workspace = ports.context.runWorkspace;
  if ((kind !== "csharp" && kind !== "shader_import") || !workspace || !boundary || boundary.receipt ||
      boundary.sequence !== command.payload.mutationSequence ||
      aggregate?.run?.identity.runId !== command.run.runId || !aggregate.scheduledCommands.some(item =>
        item.idempotencyKey === command.idempotencyKey && item.payload.runtimeOwnedUnityCompile === true)) {
    throw new Error("UNITY_COMPILE_AUTHORITY_INVALID");
  }
  const staticCheck = !shader && useStaticCSharpCompiler(aggregate, boundary.targets);
  const timeoutMs = staticCheck ? CSHARP_TIMEOUT_MS : UNITY_COMPILE_TIMEOUT_MS;
  const authorization = authorizationFor(ports);
  const consoleScope = runtimeV2EditorDiagnosticScope(aggregate);
  const consoleBinding = consoleScope?.editorPid ? {
    editorPid: consoleScope.editorPid, editorVersion: consoleScope.editorVersion,
  } : undefined;
  const pipeline = runtimeV2PipelineCompilerBaseline(aggregate);
  const args = { command: shader ? "unity command script eval" : "unity recompile" };
  const nativeAllowed = authorization.capabilityRegistry.tools.run_command?.enabled &&
    !authorization.policy.disabledRiskLevels.includes("shell") &&
    !runtimeV2ToolCapabilityRestriction(ports, "run_command", args) &&
    !runtimeV2ToolApprovalCapability(ports, "run_command", args);
  // The approved C# frontier already coalesces pending writes before this
  // command. A scheduled check must flush that debt even with a closed Editor.
  const projectHint = (path: string) => {
    const segments = path.split("/");
    const assets = segments.flatMap((part, index) => /^(?:Assets|Packages)$/i.test(part) ? [index] : []);
    return assets.length === 1 ? segments.slice(0, assets[0]).join("/") || "." : null;
  };
  const currentProjectHint = boundary.targets[0] ? projectHint(boundary.targets[0]) : null;
  const deferClosed = !(kind === "csharp" && aggregate.strategy === "plan" && aggregate.workPlan?.status === "approved") && deriveRuntimeV2PlanExecutionFrontier(aggregate)?.steps.some(step =>
    step.status !== "completed" && step.targets.some(path => {
      const target = resolveTarget(path, workspace);
      return !!target && (shader || currentProjectHint !== null && projectHint(target) === currentProjectHint);
    })) === true;
  let result = await executeRuntimeV2ToolWithDeadline({
    toolName: UNITY_COMPILE_PROJECT_TOOL,
    toolTimeoutMs: timeoutMs + 2_000,
    lifecycleDeadlineAt: ports.lifecycleDeadlineAt,
    now: ports.now,
    activity: { run: command.run, commandKey: command.idempotencyKey, signal, toolName: UNITY_COMPILE_PROJECT_TOOL,
      target: boundary.targets[0] },
    task: async (): Promise<UnityCompilationResult> => {
      const startedAt = Date.now();
      const deadlineAt = Math.min(startedAt + timeoutMs, ports.lifecycleDeadlineAt ?? Infinity);
      if (staticCheck) return checkCSharp(ports, aggregate, signal, deadlineAt, boundary.targets, boundary.expectedVersions);
      const requirement = aggregate.objective.completionRequirement;
      if (requirement?.kind === "workspace_change" && requirement.avoidUnityEditor) {
        return { status: "unavailable", kind, message: "UNITY_EDITOR_EXCLUDED: Editor checks are excluded for this request." };
      }
      if (shader && !boundary.importTargets) return { status: "unavailable", kind,
        message: "UNITY_SHADER_INCLUDE_OWNER_UNVERIFIED: read the exact dependent Shader source before verifying these changes." };
      let nativeResult: UnityCompilationResult = {
        status: "unavailable",
        message: nativeAllowed
          ? "UNITY_COMPILE_VERDICT_UNAVAILABLE: no verified result for this Editor and file set."
          : "UNITY_COMPILE_REQUIRES_PERMISSION: use a separately approved compiler command.",
      };
      if (nativeAllowed) {
        try {
          const output = await runUnityEditorOperation(UNITY_COMPILE_PROJECT_TOOL, {
            workspace, deferClosed, checkKind: kind, targets: boundary.targets, expectedVersions: boundary.expectedVersions,
            ...(shader ? { shaderImportTargets: boundary.importTargets } : {}),
            ...(consoleBinding ? { consoleBinding } : {}),
          }, signal, deadlineAt) as UnityCompilationResult | null;
          if (output && (!output.kind || output.kind === kind) &&
              ["passed", "failed", "unavailable", "not_unity_project", "deferred_closed", "project_fragment"].includes(output.status)) {
            const verifiedTargets = boundary.targets.every(path => unityCheckTargetInProject(path, output.projectRoot)) &&
              output.targets?.length === boundary.targets.length &&
              output.targets.every((target, index) => target.path === boundary.targets[index] &&
                (!shader && target.version === null || /^sha256-[a-f0-9]{64}$/.test(target.version || "")) &&
                (!(target.path in boundary.expectedVersions) || boundary.expectedVersions[target.path] === target.version));
            const verifiedEditor = output.editor === "connected"
              ? Number.isSafeInteger(output.editorPid) && Number(output.editorPid) > 0
              : !shader && output.editor === "closed";
            const verifiesIncludes = !shader || boundary.importTargets?.length === boundary.targets.length ||
              boundary.importTargets?.every(path => output.importedPaths?.includes(path));
            const matchesBinding = !consoleBinding || output.editor === "connected" &&
              output.editorPid === consoleBinding.editorPid && output.editorVersion === consoleBinding.editorVersion &&
              (output.projectRoot ?? ".") === ".";
            const source = output.editor === "closed" ? "unity_editor_batch" : "unity_cli";
            if (output.status === "passed" || consoleBinding && output.status === "failed") {
              if (verifiedTargets && verifiedEditor && matchesBinding && (output.status === "failed" || verifiesIncludes)) {
                nativeResult = { ...output, source };
              } else if (consoleBinding) {
                nativeResult = { status: "unavailable", message: "UNITY_EDITOR_INSTANCE_CHANGED: the Editor result did not match the Console binding and checked source versions." };
              }
            } else {
              nativeResult = (output.status === "failed" || output.status === "unavailable" && !!output.batchAttempts) && verifiedTargets && verifiedEditor
                ? { ...output, source }
                : output;
            }
          }
        } catch (error) {
          signal.throwIfAborted();
          nativeResult = { status: "unavailable", message: String(error instanceof Error ? error.message : error).slice(0, 1_200) };
        }
      }
      if (pipeline && nativeResult.status === "passed") {
        const postCompileConsole = await confirmRuntimeV2BoundUnityConsole(ports, workspace, pipeline.scope, Date.now(), deadlineAt, signal, true);
        if (postCompileConsole) nativeResult = { ...nativeResult, postCompileConsole };
      }
      if (nativeResult.status !== "unavailable" ||
          consoleBinding ||
          boundary.targets.some(path => !unityCheckTargetInProject(path)) ||
          nativeResult.projectRoot && nativeResult.projectRoot !== ".") return nativeResult;
      try {
        const mcpResult = await observeBoundUnityMcpDiagnostics({
          ports, signal, deadlineAt, workspace, kind, targets: boundary.targets, expectedVersions: boundary.expectedVersions,
          importTargets: boundary.importTargets,
        });
        return mcpResult ? { ...mcpResult, projectRoot: ".", source: "unity_mcp" } : nativeResult;
      } catch (error) {
        signal.throwIfAborted();
        const reasonCode = error instanceof Error ? /^MCP_UNITY_[A-Z_]+\b/.exec(error.message)?.[0] : undefined;
        ports.logStoreEvent("runtime_v2_unity_mcp_check_unavailable", {
          sessionKey: command.run.sessionKey, turnId: command.run.turnId, runId: command.run.runId,
          commandKey: command.idempotencyKey, checkKind: kind, reasonCode: reasonCode ?? "mcp_check_failed",
        });
        return nativeResult;
      }
    },
  });
  signal.throwIfAborted();
  result = withUnityAvailability(ports, { ...result, kind }, boundary.targets);
  const en = ports.context.phaseLanguage === "en";
  const silent = result.status === "not_unity_project" || result.status === "deferred_closed";
  const projectFragment = result.status === "project_fragment";
  const success = result.status === "passed" || silent;
  const message = result.status === "passed"
    ? staticCheck ? (en ? ".NET C# static compilation passed" : ".NET C# 静态编译通过")
      : (shader ? (en ? "Shader import verified" : "已验证 Shader 导入") : (en ? "Compilation passed" : "编译通过"))
    : unityCompilationMessage(result) || (en ? "No verified Editor check result." : "未取得可验证的 Editor 检查结果。");
  const sourceSummary = unityEditorCheckSourceSummary(result, en ? "en" : "zh");
  ports.logStoreEvent("runtime_v2_unity_compilation_completed", {
    sessionKey: command.run.sessionKey, turnId: command.run.turnId, runId: command.run.runId,
    commandKey: command.idempotencyKey, mutationSequence: boundary.sequence,
    status: result.status, checkKind: kind, projectRoot: result.projectRoot ?? null, editor: result.editor ?? null, editorPid: result.editorPid ?? null, editorInstanceId: result.editorInstanceId ?? null, targets: boundary.targets,
    errorCount: result.status === "passed" ? result.errorCount ?? 0 :
      result.status === "failed" ? result.errorCount ?? (result.diagnostics?.length || null) : null,
    reasonCode: /^(?:UNITY|DOTNET)_[A-Z_]+\b/.exec(result.message ?? "")?.[0] ?? null,
    batchAttempts: result.batchAttempts ?? null, batchExitCode: result.batchExitCode ?? null,
    diagnostics: result.diagnostics?.slice(0, 12).map(({ file, line, code }) => ({ file, line, code })),
    source: result.source ?? null, sdkVersion: result.sdkVersion, assemblies: result.assemblies,
    missingPackage: result.missingPackage,
    addedSourceCount: result.addedSources?.length, origins: result.diagnostics?.slice(0, 12).map(item => item.origin),
  });
  return {
    type: "tool.completed", run: command.run, idempotencyKey: command.idempotencyKey,
    status: success ? "succeeded" : projectFragment ? "blocked" : "failed", effectKind: "observation", evidence: [],
    modelContent: JSON.stringify(result),
    ...(success ? {} : projectFragment ? { failureKind: "target_invalid", failureReasonCode: "unity_project_fragment" } : { failureKind: "execution_failed", failureReasonCode: shader
      ? (result.status === "failed" ? "unity_shader_import_failed" : "unity_shader_import_unavailable")
      : (result.status === "failed" ? "unity_compilation_failed" : "unity_compilation_unavailable") }),
    ...(silent ? {} : { presentation: {
      toolName: shader ? "unity_import_shader" : UNITY_COMPILE_PROJECT_TOOL, target: boundary.targets.join(", "), message,
      ...(sourceSummary ? { receiptSummary: sourceSummary } : {}),
    } }),
  };
}
