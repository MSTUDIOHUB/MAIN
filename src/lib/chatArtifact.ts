import { renderPixelSpec } from "./pixelSpec";
import { sha256Hex } from "./sha256";
import type { ToolDefinition } from "./toolSchemas";
import { CREATE_ARTIFACT_TOOL_NAME } from "./runtime-v2/workspaceReadPolicy";

/** A bounded, immutable chat attachment. This is deliberately not a file path. */
export interface ChatArtifact {
  readonly name: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly dataUrl: string;
  readonly width?: number;
  readonly height?: number;
}

export const CHAT_ARTIFACT_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: CREATE_ARTIFACT_TOOL_NAME,
    description: "Attach one downloadable file to this conversation, without disk access, Python or a shell. " +
      "For a code-drawn PNG sprite supply PixelSpec JSON (no image model). Each call renders one frame/palette, " +
      "defaulting to the base layers and palette. For text, Markdown, CSV, JSON or SVG supply the file text. Up to 128 KiB.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Filename only with .png, .txt, .md, .csv, .json or .svg extension." },
        content: { type: "string", description: 'Raw text. For .png use JSON like {"schema":"codeart2d.pixelspec.v1","canvas":[3,3],"palette":{"a":"#fff"},"layers":[{"name":"body","rows":[".a.","aaa","a.a"]}]}. Max 256x256. Dot or space is transparent. Omit outline when drawing to the edges. An automatic outline requires a transparent margin on all four sides.' },
        variant: { type: "string", description: "Optional named PixelSpec palette variant." },
        frame: { type: "string", description: "Optional named PixelSpec frame." },
      },
      required: ["name", "content"],
      additionalProperties: false,
    },
  },
};

const media = new Map([
  ["png", "image/png"], ["txt", "text/plain"], ["md", "text/markdown"],
  ["csv", "text/csv"], ["json", "application/json"], ["svg", "image/svg+xml"],
]);
const MAX_BYTES = 128 * 1024;

function contentType(name: unknown) {
  if (typeof name !== "string" || name.length > 120 || name !== name.trim() ||
      /^[.]/.test(name) || /[\\/<>:"|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name)) return;
  return media.get(/\.([a-z]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "");
}

/** Validate the closed type/filename pair again before displaying a saved attachment. */
export function isChatArtifact(value: unknown): value is ChatArtifact {
  if (!value || typeof value !== "object") return false;
  const a = value as ChatArtifact;
  if (!a.mimeType || contentType(a.name) !== a.mimeType || !Number.isSafeInteger(a.byteLength) ||
      a.byteLength < 1 || a.byteLength > MAX_BYTES || typeof a.dataUrl !== "string") return false;
  const prefix = "data:" + a.mimeType + ";base64,";
  return a.dataUrl.startsWith(prefix) && a.dataUrl.length === prefix.length + Math.ceil(a.byteLength / 3) * 4 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(a.dataUrl.slice(prefix.length));
}

function optionalName(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return;
  if (typeof value !== "string" || value.length > 120) throw Error("Use a short string for the variant or frame name.");
  return value;
}

function dataUrl(mimeType: string, bytes: Uint8Array): string {
  if (!bytes.length || bytes.length > MAX_BYTES) throw Error("Attachment must be 1–131072 bytes.");
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return "data:" + mimeType + ";base64," + btoa(binary);
}

/** Emit only metadata to the model. Bytes live in the bounded UI receipt. */
export function createChatArtifact(args: Record<string, unknown>): { artifact: ChatArtifact; receipt: Record<string, unknown> } {
  const { name, content } = args;
  const mimeType = contentType(name);
  if (typeof name !== "string" || !mimeType) throw Error("Use a filename without directories, ending in .png, .txt, .md, .csv, .json or .svg.");
  const variant = optionalName(args.variant);
  const frame = optionalName(args.frame);
  const text = typeof content === "string" ? content : content && typeof content === "object" &&
    (mimeType === "image/png" || mimeType === "application/json") ? JSON.stringify(content) : "";
  if (!text.trim() || text.length > MAX_BYTES) throw Error("Provide nonempty file content up to 128 KiB.");
  const source = new TextEncoder().encode(text);
  if (source.length > MAX_BYTES) throw Error("File content exceeds 128 KiB.");
  if (mimeType === "application/json") JSON.parse(text);
  if (mimeType === "image/svg+xml" && !/^\s*(?:<\?xml[^>]*>\s*)?<svg\b[\s\S]*(?:<\/svg>|\/>)\s*$/i.test(text)) {
    throw Error("Provide the SVG document without Markdown fences.");
  }
  const image = mimeType === "image/png" ? renderPixelSpec(JSON.parse(text), variant, frame) : null;
  const bytes = image?.bytes ?? source;
  const metadata = { name, mimeType, byteLength: bytes.length, ...(image && { width: image.width, height: image.height }) };
  const artifact = { ...metadata, dataUrl: dataUrl(mimeType, bytes) };
  const receipt = {
    type: "chat.artifact", success: true, ...metadata, dataUrlDigest: sha256Hex(artifact.dataUrl),
    ...(image && { renderer: "PixelSpec", artSource: "code", variant, frame }),
    delivery: "Attached to this turn. No disk file was written. Refer to the attachment by filename.",
  };
  return { artifact, receipt };
}
