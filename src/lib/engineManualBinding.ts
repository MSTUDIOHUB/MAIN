import { engineManualPresetId, isEngineManualIndexed } from "./engineManualDetails";
import type { KnowledgeBase } from "./ipc";
import type { KnowledgeReference } from "./knowledgeReferences";
import type { EngineManualPresetId } from "./engineManualSkills";

// Remote requests and the desktop composer share one JS context. Local
// storage does not dispatch a storage event back to the window that wrote it.
const bindingListeners = new Set<() => void>();
export function subscribeWorkspaceEngineManual(listener: () => void): () => void {
  bindingListeners.add(listener);
  return () => { bindingListeners.delete(listener); };
}

function workspaceBindingKey(workspace: string, paused = false): string {
  return `main:workspace-engine-manual${paused ? "-paused" : ""}:${workspace.trim()}`;
}

function readWorkspaceManual(workspace: string | null | undefined, paused: boolean): EngineManualPresetId | null {
  if (!workspace?.trim()) return null;
  try {
    return engineManualPresetId(globalThis.localStorage.getItem(workspaceBindingKey(workspace, paused)) ?? "");
  } catch {
    return null;
  }
}

export function getWorkspaceEngineManualBinding(workspace?: string | null): EngineManualPresetId | null {
  return readWorkspaceManual(workspace, false);
}

// Only the composer may offer to resume a paused version. Runtime lookups use the active key alone.
export function getPausedWorkspaceEngineManual(workspace?: string | null): EngineManualPresetId | null {
  return readWorkspaceManual(workspace, true);
}

export function setWorkspaceEngineManualBinding(workspace: string, presetId: EngineManualPresetId | null): void {
  if (!workspace.trim()) return;
  const key = workspaceBindingKey(workspace);
  const pausedKey = workspaceBindingKey(workspace, true);
  if (presetId) {
    globalThis.localStorage.setItem(key, presetId);
    globalThis.localStorage.removeItem(pausedKey);
  } else {
    const previous = getWorkspaceEngineManualBinding(workspace);
    if (previous) globalThis.localStorage.setItem(pausedKey, previous);
    globalThis.localStorage.removeItem(key);
  }
  bindingListeners.forEach(listener => listener());
}

export async function resolveActiveEngineKnowledgeReferences(input: {
  readonly boundPresetId: EngineManualPresetId | null;
  readonly knowledgeBases: readonly KnowledgeBase[];
  readonly explicitReferences?: readonly KnowledgeReference[];
}, dependencies: {
  readonly listBases: () => Promise<readonly KnowledgeBase[]>;
}): Promise<{
  readonly references: readonly KnowledgeReference[];
  readonly activePresetIds: readonly string[];
}> {
  const explicit = [...(input.explicitReferences || [])];
  const withoutWorkspaceManual = {
    references: Object.freeze(explicit),
    activePresetIds: Object.freeze([] as string[]),
  };
  const { boundPresetId } = input;
  if (!boundPresetId) return withoutWorkspaceManual;
  let bases: readonly KnowledgeBase[];
  try {
    bases = await dependencies.listBases();
  } catch {
    bases = input.knowledgeBases;
  }
  // Existing message references retain their scope, including those saved by earlier versions of the picker.
  if (explicit.some(ref => bases.some(base => ref.kbId === base.id && base.presetId))) return withoutWorkspaceManual;
  const selected = bases
    .filter(base => base.presetId === boundPresetId && isEngineManualIndexed(base))
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.id.localeCompare(b.id))[0];
  if (!selected) return withoutWorkspaceManual;
  const standby: KnowledgeReference = Object.freeze({
    kind: "base",
    kbId: selected.id,
    indexRevision: selected.indexRevision,
    label: selected.name,
    activationMode: "workspace_active",
    presetId: boundPresetId,
  });
  return {
    references: Object.freeze([...explicit, standby]),
    activePresetIds: Object.freeze([boundPresetId]),
  };
}
