import { getPausedWorkspaceEngineManual, getWorkspaceEngineManualBinding } from "../engineManualBinding";
import { GLOBAL_CHAT_KEY } from "../sessionTypes";
import type { RemoteEngineManualBinding } from "./workbench";

// The desktop preference belongs to the workspace, even when a phone views
// a different session. The catalog and indexes are fetched only on demand.
export function readRemoteEngineManual(workspace: string): RemoteEngineManualBinding | null {
  if (!workspace || workspace === GLOBAL_CHAT_KEY) return null;
  try {
    if (!globalThis.localStorage) return null;
  } catch {
    return null;
  }
  return {
    selected: getWorkspaceEngineManualBinding(workspace),
    paused: getPausedWorkspaceEngineManual(workspace),
  };
}
