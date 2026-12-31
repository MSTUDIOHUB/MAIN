import { MAX_COMMAND_SCREENSHOT_CANDIDATES } from "./validationContract";
import { isAbsoluteWorkspacePath } from "./workspacePaths";

export const VALIDATION_WORKSPACE_IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"] as const;
const imageExtension = "\\.(?:" + VALIDATION_WORKSPACE_IMAGE_EXTENSIONS.join("|") + ")";
const imageEnd = new RegExp(imageExtension + "$", "i");
const imageMention = new RegExp(imageExtension + "\\b", "i");
const jsonEnd = /\.json$/i;
const manifestField = /^(?:(?:output[_-]?)?manifest|metadata|report)(?:[_-]?(?:path|file))?$/i;
const outputField = /^(?:outputs?|artifacts?|previews?|reviews?|screenshots?)(?:[_-]?(?:path|file)s?)?$/i;
const inputField = /^(?:inputs?|sources?|dependencies|args|arguments)$/i;

/** Native reads also check canonical containment, including symlinks. */
function workspacePath(value: string, workspace: string, directory: string | null = ""): string | null {
  const path = value.trim().replace(/\\/g, "/");
  const root = workspace.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  let relative = path.replace(/^(?:\.\/)+/, "");
  if (isAbsoluteWorkspacePath(path)) {
    const windows = /^(?:[a-z]:\/|\/\/)/i.test(root);
    if (!root || !(windows ? path.toLowerCase().startsWith(root.toLowerCase() + "/") : path.startsWith(root + "/"))) return null;
    relative = path.slice(root.length + 1);
  } else if (directory === null) {
    return null; // A relative path from a working directory outside the workspace.
  } else if (directory && (path.startsWith("./") || !relative.startsWith(directory))) {
    // Some producers print workspace-relative names. An explicit ./ always
    // refers to the command's working directory or the manifest's parent.
    relative = directory + relative;
  }
  if (/[\u0000-\u001f\u007f"<>|*?:]/.test(relative) ||
      relative.split("/").some(part => !part || part === "." || part === "..")) return null;
  return relative;
}

export function normalizeWorkspaceImageRelativePath(rawPath: string, workspace: string): string | null {
  const path = rawPath.trim().replace(/^["'\x60]+|["'\x60),;>]+$/g, "");
  return imageEnd.test(path) ? workspacePath(path, workspace) : null;
}

// Read quoted fields and bare paths in the order emitted. Consume an entire
// absolute path, including spaces, so a rejected path can't donate its suffix.
const quotedField = /"([^"\r\n]*)"|'([^'\r\n]*)'|\x60([^\x60\r\n]*)\x60/;
const absolute = /(?:[a-z]:)?\/(?:[^\s"'\x60<>|*?:,;]| (?![ /]))*?/;
const relative = /[^\s"'\x60<>|*?()[\]{},;:=]+?/;
const textToken = new RegExp(quotedField.source + "|(?:^|[\\s(\\[{,:;=])((?:" +
  absolute.source + "|" + relative.source + ")" + imageExtension + ")(?=[\\s)\\]},;:>]|$)", "gi");

function visitJson(value: unknown, visit: (name: string, value: string) => void, name = "", depth = 0) {
  if (depth > 16) return;
  if (typeof value === "string") visit(name, value);
  else if (Array.isArray(value)) {
    for (const entry of value) visitJson(entry, visit, name, depth + 1);
  } else if (value && typeof value === "object") {
    for (const [field, entry] of Object.entries(value)) {
      if (!inputField.test(field)) {
        const key = /^(?:path|file)$/i.test(field) && name ? name : field;
        visitJson(entry, visit, key, depth + 1);
      }
    }
  }
}

/** Prefer complete JSON values (including pretty printing), then JSON lines
 * interleaved with command diagnostics. Do not scan parsed JSON a second time. */
export function commandOutputFiles(text: string, workspace: string,
    { limit = MAX_COMMAND_SCREENSHOT_CANDIDATES, cwd = ".", namedOutputsOnly = false }:
    { limit?: number; cwd?: string | null; namedOutputsOnly?: boolean } = {}) {
  const images = new Set<string>();
  const manifests = new Set<string>();
  const directory = cwd === null ? null : cwd === "." ? "" : cwd + "/";
  let rejected = false;
  function addImage(value: string) {
    if (images.size >= limit || !imageEnd.test(value)) return;
    const path = workspacePath(value, workspace, directory);
    if (path) images.add(path);
    else rejected = true;
  }
  function parseJson(raw: string) {
    if (!/^[\[{"]/.test(raw)) {
      const start = raw.indexOf("{");
      if (start < 0 || !raw.endsWith("}")) return false;
      raw = raw.slice(start);
    }
    let result: unknown;
    try { result = JSON.parse(raw); } catch { return false; }
    visitJson(result, (field, value) => {
      if (manifestField.test(field) && jsonEnd.test(value)) {
        const path = workspacePath(value, workspace, directory);
        if (path) manifests.add(path);
        else rejected = true;
      } else if (!namedOutputsOnly || outputField.test(field)) addImage(value);
    });
    return true;
  }
  if (text && (imageMention.test(text) || /\.json\b/i.test(text)) && !parseJson(text.trim())) {
    for (const line of text.split(/\r?\n/)) {
      if (!parseJson(line.trim()) && !namedOutputsOnly && imageMention.test(line)) {
        for (const match of line.replace(/\\/g, "/").matchAll(textToken)) {
          addImage(match[1] ?? match[2] ?? match[3] ?? match[4]);
          if (images.size >= limit) break;
        }
      }
      if (images.size >= limit) break;
    }
  }
  return { images: [...images], manifests: [...manifests], rejected };
}

export function extractCandidateWorkspaceImagePaths(text: string, workspace: string, limit = MAX_COMMAND_SCREENSHOT_CANDIDATES) {
  return commandOutputFiles(text, workspace, { limit }).images;
}

export interface CommandImageCandidate {
  path: string;
  bytes?: number;
  sha256?: string;
}

/** Only output records grant candidates. A preview reference can prioritize
 * a listed image, never introduce an input file or a second manifest. */
export function manifestImages(value: unknown, workspace: string, manifest: string) {
  const files = new Map<string, CommandImageCandidate>();
  const previews = new Set<string>();
  const directory = manifest.slice(0, manifest.lastIndexOf("/") + 1);
  const resolve = (name: unknown) => {
    if (typeof name !== "string" || !imageEnd.test(name)) return null;
    const path = workspacePath(name, workspace, directory);
    return path?.startsWith(directory) ? path : null;
  };
  visitJson(value, (key, name) => {
    if (!/^previews?(?:[_-]?(?:file|path))?$/i.test(key)) return;
    const path = resolve(name);
    if (path) previews.add(path);
  });
  if (value && typeof value === "object") {
    for (const [key, entries] of Object.entries(value)) {
      if (!/^(?:outputs|artifacts)$/i.test(key) || !Array.isArray(entries)) continue;
      for (const entry of entries) {
        const path = resolve(typeof entry === "string" ? entry : entry?.path ?? entry?.file);
        if (!path || files.has(path)) continue;
        const { bytes, sha256 } = entry;
        if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes <= 0)) continue;
        if (sha256 !== undefined && (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(sha256))) continue;
        files.set(path, { path, bytes, sha256: sha256?.toLowerCase() });
        if (entry.role === "preview" || entry.kind === "preview") previews.add(path);
      }
    }
  }
  return { files, previews };
}
