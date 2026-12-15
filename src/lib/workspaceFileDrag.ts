import { canvasRelativeFilePath, createCanvasNodeId } from "./canvasBoard";
import { getFileMetadata } from "./ipc";

export const WORKSPACE_FILE_MIME = "application/x-main-workspace-file";
let active: { id: string; workspace: string; path: string } | null = null;

// Keep absolute paths inside the app. A cross-window or fabricated drop cannot resolve an id.
export function beginWorkspaceFileDrag(transfer: DataTransfer, workspace: string, path: string) {
  active = { id: createCanvasNodeId(), workspace, path };
  transfer.effectAllowed = "copy";
  transfer.setData(WORKSPACE_FILE_MIME, active.id);
  document.documentElement.dataset.workspaceFileDrag = "true";
}

export function endWorkspaceFileDrag() {
  active = null;
  delete document.documentElement.dataset.workspaceFileDrag;
}

export async function resolveWorkspaceFileDrag(transfer: DataTransfer, workspace: string, language: "zh" | "en") {
  const zh = language === "zh";
  const item = active;
  if (!item || item.id !== transfer.getData(WORKSPACE_FILE_MIME) || !workspace || workspace !== item.workspace) {
    throw new Error(zh ? "请从当前项目的文件面板拖入文件。" : "Drag a file from the current project's Files panel.");
  }
  const relative = canvasRelativeFilePath(workspace, item.path);
  if (!relative || /[:\\\x00-\x1f\x7f]/.test(relative)) {
    throw new Error(zh ? "文件路径超出当前项目或格式无效。" : "Invalid path or file outside this project.");
  }
  try {
    // Native metadata checks the canonical path, including symlinks, against this workspace.
    const meta = await getFileMetadata(relative, workspace);
    if (!meta) throw new Error("FILE_METADATA_NOT_FOUND");
  } catch (error) {
    const missing = String(error).includes("FILE_METADATA_NOT_FOUND");
    const reason = missing ? (zh ? "文件已移除" : "File no longer exists")
      : (zh ? "无法读取文件，请检查项目范围和访问权限" : "Cannot read file. Check project scope and permissions");
    throw new Error(`${reason} · ${relative}`);
  }
  return relative;
}
