import {
  bindWorkspaceUnityCliConsole, bindWorkspaceUnityOfficialMcp, normalizeMcpWorkspace, probeWorkspaceUnityCliConsole,
  withoutWorkspaceUnityOfficialMcp, workspaceEditorObservationTools, unityCliProbeIssue, unityOfficialMcpProbeIssue,
  workspaceUnityAvailability, boundWorkspaceEditorObservation, workspaceUnityOfficialConsoleRead,
  UNITY_MCP_CONSOLE_ARGS, UNITY_MCP_REPAIR_CONSOLE_ARGS, type WorkspaceMcpSnapshot,
} from "../../lib/workspaceMcp";
import type { ToolExecutionOptions } from "../../lib/toolExecutor";
import { runtimeV2EditorConsoleEvidence, runtimeV2OfficialConsoleEvidence } from "../../lib/runtime-v2/editorConsoleEvidence";
import { unityCheckTargetInProject, type UnityCompilationResult } from "../../lib/runtime-v2/unityCompilationContract";
import { UNITY_CONSOLE_TOOL_NAMES, UNITY_MCP_CONSOLE_TOOL, UNITY_OFFICIAL_MCP_CONSOLE_TOOL } from "../../lib/runtime-v2/workspaceReadPolicy";
import type { RuntimeV2ExecutionPortsInput } from "./executionTypes";

export function runtimeV2WorkspaceMcpSnapshot(ports: RuntimeV2ExecutionPortsInput) {
  return ports.live.workspaceMcpOverride ?? ports.context.workspaceMcpSnapshot;
}

/** Interpret results against the exact snapshot used to execute the call,
 * even if a concurrent probe has since replaced the active Editor. */
export function runtimeV2ConnectorForCall(
  options: ToolExecutionOptions, workspace: string, toolName: string, args: Readonly<Record<string, unknown>>,
) {
  const resolved = options.toolCatalog?.lookup(toolName);
  if (resolved?.status !== "resolved") return;
  const { entry } = resolved;
  const snapshot = options.workspaceMcpSnapshot;
  const observation = boundWorkspaceEditorObservation(snapshot, workspace, entry, args);
  if (!observation && entry.source !== "mcp") return;
  return {
    observation,
    consoleEvidence(result: Record<string, unknown>) {
      if (observation?.kind === "console") {
        const readArgs = entry.executionName === UNITY_MCP_CONSOLE_TOOL
          ? options.unityConsoleRepairScope ? UNITY_MCP_REPAIR_CONSOLE_ARGS : UNITY_MCP_CONSOLE_ARGS : args;
        return runtimeV2EditorConsoleEvidence({ workspace, binding: observation.binding, args: readArgs, result });
      }
      const binding = workspaceUnityOfficialConsoleRead(snapshot, workspace, entry, args);
      if (binding) return runtimeV2OfficialConsoleEvidence(workspace, binding, result);
    },
  };
}

export function withUnityAvailability(
  ports: RuntimeV2ExecutionPortsInput, result: UnityCompilationResult, targets: readonly string[],
): UnityCompilationResult {
  // The workspace binding cannot describe a nested Unity project.
  if (result.projectRoot && result.projectRoot !== "." || !targets.every(target => unityCheckTargetInProject(target))) return result;
  const availability = workspaceUnityAvailability(runtimeV2WorkspaceMcpSnapshot(ports), ports.context.runWorkspace);
  return availability ? { ...result, availability } : result;
}

export function setRuntimeV2WorkspaceMcpSnapshot(ports: RuntimeV2ExecutionPortsInput, snapshot: WorkspaceMcpSnapshot) {
  ports.live.workspaceMcpOverride = snapshot;
  ports.live.authorization = null;
}

export function dismissRuntimeV2UnityOfficialMcpOffer(ports: RuntimeV2ExecutionPortsInput) {
  const snapshot = runtimeV2WorkspaceMcpSnapshot(ports);
  if (snapshot?.unityOfficialMcpOfferVersion) {
    setRuntimeV2WorkspaceMcpSnapshot(ports, Object.freeze({ ...snapshot, unityOfficialMcpOfferVersion: undefined }));
  }
}

/** Runs only after the permission adapter accepts this exact invocation. */
export async function enableRuntimeV2UnityOfficialMcp(
  ports: RuntimeV2ExecutionPortsInput, args: Record<string, unknown>, signal: AbortSignal,
) {
  const snapshot = runtimeV2WorkspaceMcpSnapshot(ports);
  const version = snapshot?.unityOfficialMcpOfferVersion;
  if (!snapshot || !version || snapshot.workspace !== normalizeMcpWorkspace(ports.context.runWorkspace || "") ||
      Object.keys(args).length) throw new Error("UNITY_OFFICIAL_MCP_ENABLE_SCOPE_MISMATCH");
  signal.throwIfAborted();
  dismissRuntimeV2UnityOfficialMcpOffer(ports);
  const pending = runtimeV2WorkspaceMcpSnapshot(ports);
  ports.get().setConfig({ unityOfficialMcpEnabled: true });
  try {
    const connected = await bindWorkspaceUnityOfficialMcp(snapshot, version, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
    signal.throwIfAborted();
    const enabled = ports.get().config.unityOfficialMcpEnabled === true;
    if (enabled) setRuntimeV2WorkspaceMcpSnapshot(ports, connected);
    return { enabled, connected: enabled, tools: enabled ? connected.mcpDiscoveredTools.filter(
      tool => tool._mainMcpOrigin?.connector === "unity_official").length : 0 };
  } catch (error) {
    signal.throwIfAborted();
    const issue = unityOfficialMcpProbeIssue(error);
    const current = runtimeV2WorkspaceMcpSnapshot(ports);
    if (current && current === pending && !current.unityOfficialMcp && ports.get().config.unityOfficialMcpEnabled) {
      setRuntimeV2WorkspaceMcpSnapshot(ports, Object.freeze({ ...current, unityOfficialMcpIssue: issue }));
    }
    ports.logStoreEvent("workspace_unity_official_mcp_unavailable", { workspace: snapshot.workspace, issue });
    return { enabled: ports.get().config.unityOfficialMcpEnabled === true, connected: false,
      message: "The official Unity MCP server could not connect to this workspace. Use another available Editor connector." };
  }
}

/** Refresh the Run's alternatives after a read failed, without replaying a call. */
export async function recoverRuntimeV2UnityConsole(
  ports: RuntimeV2ExecutionPortsInput, failedTool: string, reason: string, signal: AbortSignal,
) {
  const snapshot = runtimeV2WorkspaceMcpSnapshot(ports);
  const official = failedTool === UNITY_OFFICIAL_MCP_CONSOLE_TOOL;
  const prior = official ? snapshot?.unityOfficialMcp : snapshot?.unityCliConsole;
  if (!snapshot || !prior || signal.aborted) return undefined;
  const disconnected = reason.includes(official ? "UNITY_OFFICIAL_MCP_EDITOR_UNAVAILABLE" : "UNITY_CONSOLE_EDITOR_UNAVAILABLE");
  // Both bindings address the same PID. Neither survives an Editor restart.
  const base: WorkspaceMcpSnapshot = disconnected
    ? Object.freeze({ ...withoutWorkspaceUnityOfficialMcp(snapshot), unityCliCatalog: undefined, unityCliConsole: undefined,
        unityCliIssue: "not_connected", unityOfficialMcpIssue: snapshot.unityOfficialMcp ? "not_connected" : snapshot.unityOfficialMcpIssue })
    : official
      ? Object.freeze({ ...withoutWorkspaceUnityOfficialMcp(snapshot), unityOfficialMcpIssue: unityOfficialMcpProbeIssue(reason) })
      : Object.freeze({ ...snapshot, unityCliConsole: undefined, unityCliIssue: unityCliProbeIssue(reason) });
  let fallback: WorkspaceMcpSnapshot | undefined;
  if (official && disconnected && ports.get().config.unityOfficialMcpEnabled) {
    const rebound = await bindWorkspaceUnityOfficialMcp(base, prior.editorVersion,
      AbortSignal.any([signal, AbortSignal.timeout(10_000)])).catch(() => undefined);
    if (rebound?.unityOfficialMcp && rebound.unityOfficialMcp.editorPid !== prior.editorPid &&
        ports.get().config.unityOfficialMcpEnabled) fallback = rebound;
  }
  if (!fallback && !signal.aborted && (official || disconnected)) {
    const rebound = await bindWorkspaceUnityCliConsole(base, prior.editorVersion,
      (workspace, version) => probeWorkspaceUnityCliConsole(workspace, version, signal));
    if (official || !rebound.unityCliConsole || rebound.unityCliConsole.editorPid !== prior.editorPid) fallback = rebound;
  }
  if (signal.aborted || runtimeV2WorkspaceMcpSnapshot(ports) !== snapshot) return undefined;
  const refreshed = fallback ?? base;
  setRuntimeV2WorkspaceMcpSnapshot(ports, refreshed);
  return workspaceEditorObservationTools(refreshed).find(tool => UNITY_CONSOLE_TOOL_NAMES.has(tool.function.name))?.function.name;
}
