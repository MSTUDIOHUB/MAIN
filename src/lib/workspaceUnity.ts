import { discoverUnityCli } from "./unityCli";
import {
  bindWorkspaceUnityCliConsole, bindWorkspaceUnityOfficialMcp, unityCliProbeIssue, unityOfficialMcpProbeIssue,
  withoutWorkspaceUnityOfficialMcp, type WorkspaceMcpSnapshot,
} from "./workspaceMcp";

/** Unity 6 uses one Pipeline inventory per admission. An explicitly enabled
 * MCP server already lists the connected Editor's groups. Its Console binding
 * needs no second CLI scan. Older Editors keep their focused Console probe. */
export async function bindWorkspaceUnityIntegration(
  snapshot: WorkspaceMcpSnapshot, editorVersion: string | undefined,
  options: { tuanjie: boolean; officialEnabled: () => boolean; signal: AbortSignal },
): Promise<WorkspaceMcpSnapshot> {
  if (!snapshot.workspace || !editorVersion) return snapshot;
  if (options.tuanjie || !editorVersion.startsWith("6000.")) {
    return bindWorkspaceUnityCliConsole(snapshot, editorVersion);
  }
  const { officialEnabled, signal } = options;
  signal.throwIfAborted();
  const official = snapshot.unityOfficialMcp;
  if (official?.editorVersion === editorVersion && officialEnabled()) return snapshot;
  if (official) snapshot = withoutWorkspaceUnityOfficialMcp(snapshot);
  if (snapshot.unityCliCatalog?.editorVersion === editorVersion && !officialEnabled() &&
      snapshot.unityOfficialMcpIssue === "disabled") return snapshot;
  let view: WorkspaceMcpSnapshot = { ...snapshot, unityGameViewSupported: true };
  if ((view.unityCliCatalog ?? view.unityCliConsole)?.editorVersion !== editorVersion) {
    view = { ...view, unityCliCatalog: undefined, unityCliConsole: undefined };
  }
  if (officialEnabled()) {
    try {
      const bound = await bindWorkspaceUnityOfficialMcp(view, editorVersion, signal);
      signal.throwIfAborted();
      if (officialEnabled()) return bound;
    } catch (error) {
      if (signal.aborted && signal.reason?.name !== "TimeoutError") throw signal.reason;
      view = { ...view, unityOfficialMcpIssue: unityOfficialMcpProbeIssue(error) };
      // Both protocols use the same CLI, Editor and Pipeline service. An
      // independent MCP protocol failure still permits direct CLI discovery.
      const code = String(error instanceof Error ? error.message : error).split(":", 1)[0];
      if (signal.aborted || /^UNITY_(?:COMPILE_POLICY_|OPERATION_|COMMAND_TIMEOUT)/.test(code)) return Object.freeze(view);
      if (code === "UNITY_CLI_UNAVAILABLE" || /^UNITY_OFFICIAL_MCP_(?:EDITOR_|PIPELINE_|PROJECT_MISMATCH)/.test(code)) {
        return Object.freeze({ ...view, unityCliIssue: unityCliProbeIssue(code.replace("UNITY_OFFICIAL_MCP_", "UNITY_CLI_")) });
      }
    }
  }
  if (!officialEnabled()) view = { ...view, unityOfficialMcpOfferVersion: editorVersion, unityOfficialMcpIssue: "disabled" };
  if (view.unityCliCatalog) return Object.freeze(view);
  try {
    const catalog = await discoverUnityCli(snapshot.workspace, editorVersion, signal);
    const { editorPid } = catalog;
    const consoleBinding = catalog.commands.some(command => command.name === "console get")
      ? Object.freeze({ instanceId: `unity-cli:${editorPid}`, editorVersion, editorPid }) : undefined;
    return Object.freeze({ ...view, unityCliCatalog: catalog, unityCliConsole: consoleBinding, unityCliIssue: undefined });
  } catch (error) {
    if (signal.aborted && signal.reason?.name !== "TimeoutError") throw signal.reason;
    return Object.freeze({ ...view, unityCliIssue: unityCliProbeIssue(error) });
  }
}
