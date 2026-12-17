import { attachmentIdentity, getAttachmentDisplayName, normalizeAttachedFile, type AttachedFile } from "./attachments";
import {
  getRegisteredPersistedImageThumbnail,
  MAX_PERSISTED_IMAGE_THUMBNAIL_CHARS,
} from "../utils/imageUtils";
import { relativizeToWorkspacePath } from "./workspacePaths";
import { isCanvasFileReference } from "./canvasFileReference";

export type UserContextItemKind = "mention" | "attachment" | "image" | "knowledge";
export type UserContextItemStatus = "ready" | "missing" | "failed" | "partial" | "omitted";

export interface UserContextItem {
  id: string;
  kind: UserContextItemKind;
  label: string;
  path?: string;
  status?: UserContextItemStatus;
  previewDataUrl?: string;
  /** Message-scoped originals for resubmission, omitted by the persistence sanitizer. */
  attachment?: AttachedFile;
  knowledgeReference?: import("./knowledgeReferences").KnowledgeReference;
  /** Small persisted preview generated independently from the model input. */
  thumbnailDataUrl?: string;
}

function normalizePathForDisplay(value: string): string {
  return String(value || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

/** Presentation only. Keep the original label and path for history and resubmission. */
export function getMentionPillLabel(item: UserContextItem, siblings: readonly UserContextItem[]) {
  const pathOf = (entry: UserContextItem) =>
    normalizePathForDisplay(entry.path || entry.label.replace(/^@\s*/, ""));
  const path = pathOf(item);
  const name = getAttachmentDisplayName(path);
  const peers = siblings
    .filter(entry => entry.kind === "mention" && entry !== item)
    .map(pathOf)
    .filter(other => other !== path && getAttachmentDisplayName(other) === name);
  let directory = "";
  if (peers.length) {
    const parts = path.split("/").slice(0, -1).filter(Boolean);
    for (let depth = 1; depth <= parts.length; depth++) {
      directory = parts.slice(-depth).join("/");
      if (!peers.some(other => `/${other}`.endsWith(`/${directory}/${name}`))) break;
    }
  }
  const dot = name.lastIndexOf(".");
  const splitAt = dot > 0 && dot < name.length - 1 ? dot : name.length;
  return { stem: name.slice(0, splitAt), extension: name.slice(splitAt), directory };
}

function compactOutsideWorkspacePath(path: string): string {
  const normalized = normalizePathForDisplay(path);
  if (!normalized) return "";
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return normalized;
  return `.../${parts.slice(-2).join("/")}`;
}

export function formatUserContextPathLabel(path: string, workspace?: string | null): string {
  const normalized = normalizePathForDisplay(path);
  if (!normalized) return "attachment";
  const relative = workspace ? relativizeToWorkspacePath(normalized, workspace) : normalized;
  if (relative && relative !== normalized) return relative;
  return compactOutsideWorkspacePath(normalized) || getAttachmentDisplayName(normalized);
}

export function buildUserContextItems(input: {
  contextMentions?: string[];
  attachedFiles?: Array<AttachedFile | string>;
  images?: string[];
  workspace?: string | null;
  language?: "zh" | "en";
  knowledgeReferences?: readonly import("./knowledgeReferences").KnowledgeReference[];
}): UserContextItem[] {
  const language = input.language === "en" ? "en" : "zh";
  const items: UserContextItem[] = [];
  const seen = new Set<string>();

  for (const reference of input.knowledgeReferences || []) {
    const id = reference.kind === "base" ? `knowledge:${reference.kbId}` : `knowledge:${reference.kbId}:${reference.sourceId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({ id, kind: "knowledge", label: reference.label || (reference.kind === "base" ? reference.kbId : reference.sourceId),
      status: "ready", knowledgeReference: { ...reference } });
  }

  for (const mention of input.contextMentions || []) {
    const path = String(mention || "").trim();
    if (!path) continue;
    const id = `mention:${path}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      kind: "mention",
      label: formatUserContextPathLabel(path, input.workspace),
      path,
      status: "ready",
    });
  }

  for (const entry of input.attachedFiles || []) {
    const file = normalizeAttachedFile(entry);
    const path = file.sourcePath || file.path;
    const id = `attachment:${attachmentIdentity(file)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      kind: "attachment",
      attachment: { ...file },
      label: isCanvasFileReference(file) ? file.path : file.displayName || formatUserContextPathLabel(path, input.workspace),
      path,
      status: "ready",
    });
  }

  (input.images || []).forEach((previewDataUrl, index) => {
    const id = `image:${index}`;
    const thumbnailDataUrl = getRegisteredPersistedImageThumbnail(previewDataUrl);
    items.push({
      id,
      kind: "image",
      label: language === "en" ? `Image ${index + 1}` : `截图 ${index + 1}`,
      status: "ready",
      previewDataUrl,
      ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
    });
  });

  return items;
}

export function sanitizeUserContextItemsForPersist(items: unknown): UserContextItem[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const sanitized = items
    .map((item, index): UserContextItem | null => {
      if (!item || typeof item !== "object") return null;
      const raw = item as Partial<UserContextItem>;
      const kind = raw.kind === "mention" || raw.kind === "attachment" || raw.kind === "image" || raw.kind === "knowledge"
        ? raw.kind
        : null;
      if (!kind) return null;
      const label = String(raw.label || (kind === "image" ? `Image ${index + 1}` : raw.path || "attachment")).trim();
      if (!label) return null;
      const status = raw.status === "failed" || raw.status === "ready" || raw.status === "missing" ||
        raw.status === "partial" || raw.status === "omitted" ? raw.status : undefined;
      const thumbnailDataUrl = kind === "image" &&
        typeof raw.thumbnailDataUrl === "string" &&
        raw.thumbnailDataUrl.startsWith("data:image/") &&
        raw.thumbnailDataUrl !== raw.previewDataUrl &&
        raw.thumbnailDataUrl.length <= MAX_PERSISTED_IMAGE_THUMBNAIL_CHARS
        ? raw.thumbnailDataUrl
        : undefined;
      return {
        id: String(raw.id || `${kind}:${index}`),
        kind,
        label,
        ...(typeof raw.path === "string" && raw.path.trim() ? { path: raw.path } : {}),
        ...(status ? { status } : {}),
        ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}),
      };
    })
    .filter((item): item is UserContextItem => !!item);

  return sanitized.length > 0 ? sanitized : undefined;
}
