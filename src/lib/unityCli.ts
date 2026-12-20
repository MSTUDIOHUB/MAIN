import { invoke } from "@tauri-apps/api/core";
import { runUnityEditorOperation } from "./ipc";
import { resolveWorkspaceEngineProfile } from "./workspaceEngineProfile";

export interface UnityCliUpdateStatus {
  executablePath: string;
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  packageManagerCommand?: string;
  checkError?: string;
}

export async function checkUnityCliUpdate(): Promise<UnityCliUpdateStatus> {
  const status = await invoke<UnityCliUpdateStatus>("unity_cli_check_update");
  if (!status?.currentVersion) throw new Error("UNITY_CLI_VERSION_UNAVAILABLE");
  return status;
}

export async function applyUnityCliUpdate(status: UnityCliUpdateStatus): Promise<UnityCliUpdateStatus> {
  if (!status.updateAvailable || !status.latestVersion || status.packageManagerCommand) {
    throw new Error("UNITY_CLI_UPDATE_UNAVAILABLE");
  }
  const updated = await invoke<UnityCliUpdateStatus>("unity_cli_apply_update", {
    expectedPath: status.executablePath,
    expectedVersion: status.currentVersion,
    targetVersion: status.latestVersion,
  });
  if (!updated?.packageManagerCommand && updated?.currentVersion !== status.latestVersion) {
    throw new Error("UNITY_CLI_UPDATE_UNVERIFIED");
  }
  return updated;
}

export interface UnityCliCatalog {
  readonly editorPid: number;
  readonly editorVersion: string;
  readonly commands: readonly { readonly name: string; readonly description: string }[];
}

export async function unity6WorkspaceVersion(
  workspace: string, signal: AbortSignal, source: "UNITY_CLI" | "UNITY_OFFICIAL_MCP",
): Promise<string> {
  signal.throwIfAborted();
  if (!workspace.trim()) throw new Error(`${source}_WORKSPACE_REQUIRED`);
  const profile = await resolveWorkspaceEngineProfile(workspace);
  signal.throwIfAborted();
  if (profile?.manualPresetId !== "unity6" || profile.descriptorPath !== "ProjectSettings/ProjectVersion.txt" ||
      !profile.projectVersion?.startsWith("6000.")) {
    throw new Error(`${source}_PROJECT_MISMATCH`);
  }
  return profile.projectVersion;
}

// Coalesce concurrent, read-only listings only. A completed listing belongs to
// its consumers' snapshots. Never cache an Editor binding, error or tool call.
interface PendingListing {
  readonly controller: AbortController;
  readonly result: Promise<unknown>;
  readers: number;
}
const pendingListings = new Map<string, PendingListing>();

export async function shareUnityDiscovery(
  operation: "unity_cli_catalog" | "unity_official_mcp", workspace: string, editorVersion: string, signal: AbortSignal,
) {
  signal.throwIfAborted();
  const key = JSON.stringify([operation, workspace, editorVersion]);
  let listing = pendingListings.get(key);
  if (!listing) {
    const controller = new AbortController();
    const result = runUnityEditorOperation(operation, { workspace, editorVersion }, controller.signal, Date.now() + 10_000)
      .finally(() => {
        if (pendingListings.get(key)?.controller === controller) pendingListings.delete(key);
      });
    listing = { controller, result, readers: 0 };
    pendingListings.set(key, listing);
  }
  listing.readers++;
  let cancel!: () => void;
  try {
    return await new Promise<unknown>((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      listing.result.then(resolve, reject);
    });
  } finally {
    signal.removeEventListener("abort", cancel);
    listing.readers--;
    if (listing.readers === 0 && pendingListings.get(key) === listing) {
      pendingListings.delete(key);
      listing.controller.abort();
    }
  }
}

export async function discoverUnityCli(workspace: string, editorVersion: string, signal: AbortSignal): Promise<UnityCliCatalog> {
  const result = await shareUnityDiscovery("unity_cli_catalog", workspace, editorVersion, signal) as UnityCliCatalog;
  signal.throwIfAborted();
  if (!Number.isSafeInteger(result?.editorPid) || result.editorPid <= 0 || result.editorVersion !== editorVersion ||
      !Array.isArray(result.commands) || !result.commands.length ||
      result.commands.some(command => typeof command?.name !== "string" || !command.name || typeof command.description !== "string") ||
      new Set(result.commands.map(command => command.name)).size !== result.commands.length) {
    throw new Error("UNITY_CLI_CATALOG_INVALID");
  }
  return Object.freeze({
    editorPid: result.editorPid, editorVersion,
    commands: Object.freeze(result.commands.map(({ name, description }) => Object.freeze({ name, description }))),
  });
}

export async function scanWorkspaceUnityCli(workspace: string, signal: AbortSignal) {
  return discoverUnityCli(workspace, await unity6WorkspaceVersion(workspace, signal, "UNITY_CLI"), signal);
}
