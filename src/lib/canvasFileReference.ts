import { classifyAttachment, type AttachedFile } from "./attachments";

export const CANVAS_FILE_REFERENCE_ID_PREFIX = "canvas-file:";

type CanvasFileReference = AttachedFile & { id: `${typeof CANVAS_FILE_REFERENCE_ID_PREFIX}${string}` };

export function isCanvasFileReference(entry: AttachedFile | string): entry is CanvasFileReference {
  return typeof entry !== "string" && typeof entry.id === "string" && entry.id.startsWith(CANVAS_FILE_REFERENCE_ID_PREFIX);
}

export function isCanvasFileReferenceForWorkspace(entry: AttachedFile, workspace: string): boolean {
  const path = entry.path;
  const kind = classifyAttachment(path);
  return workspace.length > 0 && entry.workspace === workspace && entry.readable === true &&
    entry.id === `${CANVAS_FILE_REFERENCE_ID_PREFIX}${path}` && entry.sourcePath === path &&
    !/[:\\\u0000-\u001f\u007f]/.test(path) &&
    path.split("/").every(segment => segment && segment !== "." && segment !== "..") &&
    (kind === "text" || kind === "document" || kind === "tabular");
}
