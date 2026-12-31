import { getFileMetadata, readFileWindow, readWorkspaceImage, type FileMetadata } from "../../lib/ipc";
import type { RuntimeV2Command } from "../../lib/runtime/contracts";
import { MAX_COMMAND_SCREENSHOT_CANDIDATES, normalizeValidationWorkspaceCwd } from "../../lib/validationContract";
import { getShellToolCwd } from "../../lib/toolExecutionContract";
import { sha256BytesHex } from "../../lib/sha256";
import {
  commandOutputFiles, manifestImages, normalizeWorkspaceImageRelativePath, type CommandImageCandidate,
} from "../../lib/commandVisualPaths";

export type CommandImageBaseline = ReadonlyMap<string, FileMetadata | null>;
const MAX_MANIFEST_BYTES = 64_000;
const MAX_MANIFESTS = 2;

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

function sameFile(a: FileMetadata, b: FileMetadata) {
  return a.sizeBytes === b.sizeBytes && a.modifiedMs === b.modifiedMs && a.path === b.path;
}

interface CaptureWindow {
  workspace: string;
  started: number;
  ended: number;
  signal: AbortSignal;
  issue: (reason: string, path?: string) => void;
}

/** Manifests and images must both belong to this execution. The end of the
 * window is fixed before any reads, including slow or failed manifest reads. */
async function readStableOutput<T>({ workspace, started, ended, signal, issue }: CaptureWindow,
    path: string, maxBytes: number, read: () => Promise<T>, baseline?: CommandImageBaseline, prior?: number) {
  let stage = "metadata";
  try {
    signal.throwIfAborted();
    const meta = await getFileMetadata(path, workspace);
    signal.throwIfAborted();
    if (!meta || !Number.isFinite(meta.sizeBytes) || !Number.isFinite(meta.modifiedMs)) return issue("metadata_invalid", path);
    if (meta.sizeBytes <= 0 || meta.sizeBytes > maxBytes) return issue("size_out_of_range", path);
    if (meta.modifiedMs > ended) return issue("after_command", path);
    const before = baseline?.get(path);
    if (before !== undefined) {
      if (before && sameFile(before, meta)) return issue("unchanged", path);
    } else if (meta.modifiedMs <= started || (prior !== undefined && meta.modifiedMs <= prior)) {
      return issue("stale", path);
    }
    stage = "read";
    const content = await read();
    signal.throwIfAborted();
    stage = "recheck";
    const after = await getFileMetadata(path, workspace);
    signal.throwIfAborted();
    if (!after || !sameFile(meta, after)) return issue("changed_during_read", path);
    return { content, meta };
  } catch (error) {
    signal.throwIfAborted();
    issue(String(error).includes("FILE_METADATA_NOT_FOUND") ? "not_found" : stage + "_failed", path);
  }
}

async function readManifest(captureWindow: CaptureWindow, path: string) {
  const file = await readStableOutput({ ...captureWindow, issue: reason => captureWindow.issue("manifest_" + reason, path) },
    path, MAX_MANIFEST_BYTES, () => readFileWindow(path, captureWindow.workspace, 1, undefined, 2000, MAX_MANIFEST_BYTES));
  if (!file) return;
  const { content, truncated } = file.content;
  if (truncated || !content || content.length > MAX_MANIFEST_BYTES) return captureWindow.issue("manifest_incomplete", path);
  try {
    const outputs = manifestImages(JSON.parse(content), captureWindow.workspace, path);
    if (!outputs.files.size) return captureWindow.issue("manifest_no_image_outputs", path);
    return outputs;
  } catch {
    captureWindow.issue("manifest_invalid_json", path);
  }
}

export async function commandVisualCandidates(captureWindow: CaptureWindow, command: RuntimeV2Command,
    args: Readonly<Record<string, unknown>> | undefined, result: Record<string, unknown>,
    baseline?: CommandImageBaseline): Promise<CommandImageCandidate[]> {
  const { workspace, issue } = captureWindow;
  const limit = MAX_COMMAND_SCREENSHOT_CANDIDATES;
  // Explicit declarations never fall back to unobserved paths.
  if (args?.screenshot_paths !== undefined) {
    if (!Array.isArray(args.screenshot_paths)) { issue("invalid_declaration"); return []; }
    for (const raw of args.screenshot_paths.slice(0, limit)) {
      const path = typeof raw === "string" && normalizeWorkspaceImageRelativePath(raw, workspace);
      if (!path) issue("invalid_declared_path");
      else if (!baseline?.has(path)) issue("baseline_unavailable", path);
    }
    return [...(baseline?.keys() ?? [])].slice(0, limit).map(path => ({ path }));
  }

  const validating = command.kind === "execute_validation" || command.phase === "validating";
  const cwd = normalizeValidationWorkspaceCwd(getShellToolCwd(args ?? {}), workspace);
  const images = new Set<string>();
  const manifests = new Set<string>();
  for (const text of [result.stdout, result.stderr]) {
    if (typeof text !== "string") continue;
    // File listings alone have no authority outside a validation command.
    const output = commandOutputFiles(text, workspace, { limit, cwd, namedOutputsOnly: !validating });
    for (const path of output.images) images.add(path);
    if (output.rejected) issue("invalid_output_path");
    for (const path of output.manifests) manifests.add(path);
  }
  if (images.size) return [...images].slice(0, limit).map(path => ({ path }));

  // A foreground producer may return a machine-readable manifest instead of
  // filenames. Never scan its output directory or adopt arbitrary file listings.
  const files = new Map<string, CommandImageCandidate>();
  const previews = new Set<string>();
  for (const path of [...manifests].slice(0, MAX_MANIFESTS)) {
    const manifest = await readManifest(captureWindow, path);
    if (!manifest) continue;
    for (const [name, file] of manifest.files) {
      files.set(name, file);
      if (manifest.previews.has(name)) previews.add(name);
    }
  }
  // The last image is the active card preview and the one available to the model.
  const selected = [...previews].slice(0, limit);
  return [...files.values()].filter(file => !previews.has(file.path)).slice(0, limit - selected.length)
    .concat(selected.map(path => files.get(path)!));
}

export async function verifiedCommandImage(captureWindow: CaptureWindow, candidate: CommandImageCandidate,
    maxBytes: number, baseline?: CommandImageBaseline, prior?: number) {
  const { path, bytes, sha256 } = candidate;
  const file = await readStableOutput(captureWindow, path, maxBytes, () => readWorkspaceImage(path, captureWindow.workspace), baseline, prior);
  if (!file) return;
  if (bytes !== undefined && bytes !== file.meta.sizeBytes) return captureWindow.issue("manifest_size_mismatch", path);
  if (sha256) {
    // Manifests hash the actual file bytes, unlike the UI's encoded image identity.
    try {
      const binary = atob(file.content.slice(file.content.indexOf(",") + 1));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      if (sha256BytesHex(bytes) !== sha256) return captureWindow.issue("manifest_digest_mismatch", path);
    } catch {
      return captureWindow.issue("manifest_digest_unavailable", path);
    }
  }
  return { imageDataUrl: file.content, meta: file.meta };
}
