import { engineManualPresetId, isEngineManualIndexed } from "./engineManualDetails";
import type { KnowledgeBase } from "./ipc";
import type { KnowledgeReference } from "./knowledgeReferences";
import type { EngineManualPresetId } from "./engineManualSkills";

function workspaceBindingKey(workspace: string): string {
  return `main:workspace-engine-manual:${workspace.trim()}`;
}

export function getWorkspaceEngineManualBinding(workspace?: string | null): EngineManualPresetId | null {
  if (!workspace?.trim()) return null;
  try {
    return engineManualPresetId(globalThis.localStorage.getItem(workspaceBindingKey(workspace)) ?? "");
  } catch {
    return null;
  }
}

export function setWorkspaceEngineManualBinding(workspace: string, presetId: EngineManualPresetId | null): void {
  if (!workspace.trim()) return;
  const key = workspaceBindingKey(workspace);
  if (presetId) globalThis.localStorage.setItem(key, presetId);
  else globalThis.localStorage.removeItem(key);
}

export async function resolveActiveEngineKnowledgeReferences(input: {
  readonly boundPresetId: EngineManualPresetId | null;
  readonly knowledgeBases: readonly KnowledgeBase[];
  readonly explicitReferences?: readonly KnowledgeReference[];
}, dependencies = {
  listBases: async () => (await import("./ipc")).knowledgeListBases(),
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
  const bases = await dependencies.listBases().catch(() => input.knowledgeBases);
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
