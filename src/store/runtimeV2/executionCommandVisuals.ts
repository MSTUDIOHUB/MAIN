import { getFileMetadata, readWorkspaceImage, type FileMetadata } from "../../lib/ipc";
import type { RuntimeV2Command } from "../../lib/runtime-v2/contracts";
import { MAX_COMMAND_SCREENSHOT_CANDIDATES } from "../../lib/validationContract";
import { extractCandidateWorkspaceImagePaths, normalizeWorkspaceImageRelativePath } from "../../lib/validationVisual";

export type CommandImageBaseline = ReadonlyMap<string, FileMetadata | null>;

/** Only inspect declared outputs before dispatch. A missing file and an
 * unavailable metadata service are different observations. */
export async function observeCommandImages(workspace: string | undefined,
    args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<CommandImageBaseline | undefined> {
  if (!workspace || args.background === true || !Array.isArray(args.screenshot_paths)) return;
  const paths = new Set(args.screenshot_paths.slice(0, MAX_COMMAND_SCREENSHOT_CANDIDATES)
    .map(path => typeof path === "string" ? normalizeWorkspaceImageRelativePath(path, workspace) : null));
  const observed = new Map<string, FileMetadata | null>();
  for (const path of paths) {
    if (!path) continue;
    signal.throwIfAborted();
    try {
      const before = await getFileMetadata(path, workspace);
      if (before && Number.isFinite(before.modifiedMs) && Number.isFinite(before.sizeBytes)) observed.set(path, before);
    } catch (error) {
      if (String(error).includes("FILE_METADATA_NOT_FOUND")) observed.set(path, null);
    }
  }
  signal.throwIfAborted();
  return observed;
}

export function commandVisualCandidates(workspace: string, command: RuntimeV2Command,
    args: Readonly<Record<string, unknown>> | undefined, result: Record<string, unknown>, baseline?: CommandImageBaseline) {
  if (args?.screenshot_paths !== undefined) return [...(baseline?.keys() ?? [])];
  // Existing validators can emit their generated filenames dynamically.
  // A path mentioned by an ordinary inspection has no visual authority.
  if (command.kind !== "execute_validation" && command.phase !== "validating") return [];
  const output = [result.stdout, result.stderr].filter(x => typeof x === "string").join("\n");
  return extractCandidateWorkspaceImagePaths(output, workspace);
}

function sameFile(a: FileMetadata, b: FileMetadata) {
  return a.sizeBytes === b.sizeBytes && a.modifiedMs === b.modifiedMs && a.path === b.path;
}

export async function verifiedCommandImage(workspace: string, path: string, started: number, ended: number,
    maxBytes: number, signal: AbortSignal, baseline?: CommandImageBaseline, prior?: number) {
  try {
    const meta = await getFileMetadata(path, workspace);
    signal.throwIfAborted();
    if (!meta || !Number.isFinite(meta.sizeBytes) || meta.sizeBytes <= 0 || meta.sizeBytes > maxBytes ||
        !Number.isFinite(meta.modifiedMs) || meta.modifiedMs > ended) return;
    const before = baseline?.get(path);
    if (before !== undefined) {
      if (before && sameFile(before, meta)) return;
    } else if (meta.modifiedMs <= started || (prior !== undefined && meta.modifiedMs <= prior)) return;
    const imageDataUrl = await readWorkspaceImage(path, workspace);
    signal.throwIfAborted();
    const after = await getFileMetadata(path, workspace);
    signal.throwIfAborted();
    if (after && sameFile(meta, after)) return { imageDataUrl, meta };
  } catch {
    signal.throwIfAborted();
  }
}
