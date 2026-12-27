import { isMarkdownBindingPath, type CanvasNoteNode } from "./canvasBoard";
import { readFile, writeFile } from "./ipc";

export interface CanvasNoteFileDeps {
  readFile: (path: string, workspace?: string) => Promise<string>;
  writeFile: (path: string, content: string, workspace?: string) => Promise<void>;
}

/** Writes a bound note node's markdown body to its workspace .md file. */
export async function syncNoteToWorkspaceFile(
  note: CanvasNoteNode,
  workspace: string,
  deps?: Partial<CanvasNoteFileDeps>,
): Promise<number> {
  const binding = note.binding;
  if (!binding) throw new Error("This note is not bound to a workspace Markdown file.");
  if (!isMarkdownBindingPath(binding.path)) {
    throw new Error("Note bindings must use a relative .md or .markdown path.");
  }
  if (!workspace) throw new Error("A workspace is required to sync a note file.");
  const write = deps?.writeFile ?? writeFile;
  await write(binding.path, note.markdown, workspace);
  return Date.now();
}

/** Reads a bound note node's workspace .md file back into markdown. */
export async function reloadNoteFromWorkspaceFile(
  note: CanvasNoteNode,
  workspace: string,
  deps?: Partial<CanvasNoteFileDeps>,
): Promise<{ markdown: string; loadedAt: number }> {
  const binding = note.binding;
  if (!binding) throw new Error("This note is not bound to a workspace Markdown file.");
  if (!isMarkdownBindingPath(binding.path)) {
    throw new Error("Note bindings must use a relative .md or .markdown path.");
  }
  if (!workspace) throw new Error("A workspace is required to reload a note file.");
  const read = deps?.readFile ?? readFile;
  const markdown = await read(binding.path, workspace);
  return { markdown, loadedAt: Date.now() };
}
