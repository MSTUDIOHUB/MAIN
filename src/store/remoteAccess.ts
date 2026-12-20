import { GLOBAL_CHAT_KEY } from "../lib/sessionTypes";
import type { RemoteWorkspaceCapability } from "../lib/remoteControl/protocol";
import { useAppStore } from "./useAppStore";

// Pairing authenticates the device. Derive its scope exclusively from MAIN's
// open projects, including background projects, never from a supplied path.
export function allowedRemoteWorkspaces(): string[] {
  const { currentWorkspace, workspaces } = useAppStore.getState();
  const paths = [currentWorkspace, ...(workspaces || []).map(w => w.path)];
  return [...new Set(paths.filter(path => path && path !== GLOBAL_CHAT_KEY)), GLOBAL_CHAT_KEY];
}

export function isRemoteWorkspaceAllowed(workspace: string) {
  return !!workspace && allowedRemoteWorkspaces().includes(workspace);
}

export function remoteCapabilities(workspace: string): RemoteWorkspaceCapability[] {
  if (!isRemoteWorkspaceAllowed(workspace)) return [];
  // Global Chat has neither a project root nor project-specific tools.
  return workspace === GLOBAL_CHAT_KEY ? ["library"] : ["files", "git", "library"];
}

// Invalidate pending responses even if a removed project is re-added while
// an async read is in flight. Switching foreground tabs alone changes nothing.
let revision = 0;
export const remoteAccessRevision = () => revision;
export function subscribeRemoteAccess(listener: () => void) {
  const membership = () => JSON.stringify(allowedRemoteWorkspaces().sort());
  let known = membership();
  return useAppStore.subscribe((state, previous) => {
    if (previous.workspaces === state.workspaces && previous.currentWorkspace === state.currentWorkspace) return;
    const current = membership();
    if (known === current) return;
    known = current;
    revision++;
    listener();
  });
}
