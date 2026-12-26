import type { EngineManualPresetId } from "./engineManualSkills";
import { inspectWorkspaceEngineProfile } from "./ipc";

export interface WorkspaceEngineProfile {
  readonly kind: "unity" | "godot" | "unreal" | "uefn";
  readonly projectRoot: string;
  readonly descriptorPath: string;
  readonly projectVersion: string | null;
  readonly manualPresetId: EngineManualPresetId | null;
  readonly engineAssociation?: string;
  readonly editorBuildTarget?: string;
}

interface WorkspaceEngineProfileOptions {
  readonly contextPaths?: readonly string[];
  readonly projectRootHint?: string;
}

/** Project metadata is guidance. It cannot authorize tools or certify a build. */
export async function resolveWorkspaceEngineProfile(
  workspace: string | null | undefined,
  options: WorkspaceEngineProfileOptions = {},
): Promise<WorkspaceEngineProfile | null> {
  if (!workspace?.trim()) return null;
  try {
    return await inspectWorkspaceEngineProfile(workspace, options.contextPaths || [], options.projectRootHint);
  } catch {
    return null;
  }
}
