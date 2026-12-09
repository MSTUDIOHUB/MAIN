import { sha256Hex } from "./sha256";

export const MAX_TURN_IMAGE_PARTS = 4;

export type VisualContextDeliveryStatus =
  | "none"
  | "queued"
  | "delivered"
  | "partially_delivered"
  | "provider_unsupported"
  | "not_delivered";

export interface VisualContextDeliveryState {
  status: VisualContextDeliveryStatus;
  expectedImageParts: number;
  deliveredImageParts: number;
  omittedImageParts: number;
  /** Model-side inspection state. Transport alone always leaves this pending. */
  recognition?: "pending" | "observed" | "unverified";
  /** Bounded, model-authored observation accepted through the visual protocol. */
  observationSummary?: string;
  /** Stable identity used to deduplicate repeated protocol markers. */
  observationId?: string;
}

/**
 * Provider-owned receipt for the exact request that produced one model
 * response. Logical messages are not proof of transport: only the final
 * serialized request body and a successfully accepted request may report
 * delivered image parts.
 */
export interface VisualTransportReceipt {
  protocol: string;
  requestAccepted: boolean;
  /** Exact runtime owner supplied by the Turn state machine. */
  owner?: VisualTransportOwner;
  /** Admitted payload cardinality bound before provider serialization. */
  expectedImageParts?: number;
  /** Digest of the ordered logical payload; raw image bytes never enter the receipt. */
  payloadDigest?: string;
  logicalImageParts: number;
  serializedImageParts: number;
  omittedImageParts: number;
  omissionReason?: string;
}

export interface VisualTransportOwner {
  sessionKey: string;
  sessionEpoch: string;
  turnId: string;
  runId: string;
  attemptId: string;
}

export interface VisualTransportRequestBinding {
  owner: VisualTransportOwner;
  expectedImageParts: number;
  payloadDigest: string;
}

type VisualMessageLike = {
  role?: string;
  content?: unknown;
  /** Runtime-only owner tag; persistence intentionally strips it with image bytes. */
  runtimeTurnId?: string;
  runtimeVisualImageParts?: number;
  runtimeVisualPayloadDigest?: string;
};

export const VISUAL_CONTEXT_OMISSION_OPEN = "[visual_context_omission]";
export const VISUAL_CONTEXT_OMISSION_CLOSE = "[/visual_context_omission]";

function normalizeImageCount(value: unknown): number {
  const count = Math.floor(Number(value) || 0);
  return Math.max(0, count);
}

function visualPayloadIdentity(value: unknown, rawBase64 = false): string | null {
  const text = String(value || "").trim();
  if (!text) return null;
  const dataUrl = text.match(/^data:image\/[^;]+;base64,(.+)$/s);
  if (dataUrl) return `base64:${dataUrl[1]}`;
  if (/^https?:\/\//i.test(text)) return `url:${text}`;
  return rawBase64 ? `base64:${text}` : null;
}

export function visualPayloadIdentitiesFromContent(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    if (!part || typeof part !== "object") return [];
    const record = part as Record<string, unknown>;
    const type = String(record.type || "").toLowerCase();
    if (type !== "image_url" && type !== "input_image") return [];
    const imageUrl = typeof record.image_url === "string"
      ? record.image_url
      : (record.image_url as Record<string, unknown> | undefined)?.url;
    const identity = visualPayloadIdentity(imageUrl);
    return identity ? [identity] : [];
  });
}

export function digestVisualPayloadIdentities(identities: readonly string[]): string {
  return sha256Hex(JSON.stringify(identities));
}

export function resolveTurnVisualPayloadBinding(
  messages: readonly VisualMessageLike[],
  input: { owner: VisualTransportOwner; expectedImageParts: number },
): VisualTransportRequestBinding | null {
  const expectedImageParts = normalizeImageCount(input.expectedImageParts);
  if (expectedImageParts <= 0 || !input.owner.turnId) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message?.role !== "user" ||
      String(message.runtimeTurnId || "").trim() !== input.owner.turnId
    ) continue;
    const identities = visualPayloadIdentitiesFromContent(message.content);
    const metadataImageParts = normalizeImageCount(message.runtimeVisualImageParts);
    const metadataDigest = String(message.runtimeVisualPayloadDigest || "").trim();
    if (identities.length !== expectedImageParts) {
      if (identities.length !== 0 || metadataImageParts !== expectedImageParts || !metadataDigest) {
        return null;
      }
      return {
        owner: { ...input.owner },
        expectedImageParts,
        payloadDigest: metadataDigest,
      };
    }
    const payloadDigest = digestVisualPayloadIdentities(identities);
    if (metadataDigest && metadataDigest !== payloadDigest) return null;
    return {
      owner: { ...input.owner },
      expectedImageParts,
      payloadDigest,
    };
  }
  return null;
}

function visualTransportOwnersEqual(
  left: VisualTransportOwner | null | undefined,
  right: VisualTransportOwner | null | undefined,
): boolean {
  return !!left && !!right &&
    left.sessionKey === right.sessionKey &&
    left.sessionEpoch === right.sessionEpoch &&
    left.turnId === right.turnId &&
    left.runId === right.runId &&
    left.attemptId === right.attemptId;
}

function getVisualMessageText(message: VisualMessageLike): string {
  return typeof message?.content === "string"
    ? message.content
    : Array.isArray(message?.content)
    ? message.content
        .filter((part) => !!part && typeof part === "object" && (part as { type?: unknown }).type === "text")
        .map((part) => String((part as { text?: unknown }).text || ""))
        .join("\n")
    : "";
}

export function countProviderOmittedVisualParts(messages: VisualMessageLike[]): number {
  let count = 0;
  const blockPattern = new RegExp(
    `${VISUAL_CONTEXT_OMISSION_OPEN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([\\s\\S]*?)${VISUAL_CONTEXT_OMISSION_CLOSE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
    "g",
  );
  for (const message of messages || []) {
    const text = getVisualMessageText(message);
    for (const match of text.matchAll(blockPattern)) {
      const imageCount = match[1].match(/^imageCount:\s*(\d+)\s*$/mi);
      count += normalizeImageCount(imageCount?.[1]);
    }
  }
  return count;
}

export function resolveVisualContextDeliveryStateFromReceipt(input: {
  expectedImageParts: number;
  expectedBinding?: VisualTransportRequestBinding | null;
  receipt?: VisualTransportReceipt | null;
}): VisualContextDeliveryState {
  const expectedImageParts = normalizeImageCount(input.expectedImageParts);
  if (expectedImageParts === 0) {
    return {
      status: "none",
      expectedImageParts: 0,
      deliveredImageParts: 0,
      omittedImageParts: 0,
    };
  }

  const receipt = input.receipt;
  const expectedBinding = input.expectedBinding;
  const exactBindingRequired = Object.prototype.hasOwnProperty.call(input, "expectedBinding");
  const receiptOwnsExpectedPayload = !exactBindingRequired || (!!expectedBinding &&
    visualTransportOwnersEqual(receipt?.owner, expectedBinding.owner) &&
    normalizeImageCount(receipt?.expectedImageParts) === expectedImageParts &&
    expectedBinding.expectedImageParts === expectedImageParts &&
    String(receipt?.payloadDigest || "") === expectedBinding.payloadDigest &&
    normalizeImageCount(receipt?.logicalImageParts) === expectedImageParts
  );
  const deliveredImageParts = receipt?.requestAccepted && receiptOwnsExpectedPayload
    ? Math.min(
        expectedImageParts,
        exactBindingRequired
          ? expectedImageParts
          : normalizeImageCount(receipt.logicalImageParts),
        normalizeImageCount(receipt.serializedImageParts),
      )
    : 0;
  const omittedImageParts = Math.max(
    normalizeImageCount(receipt?.omittedImageParts),
    expectedImageParts - deliveredImageParts,
  );
  const status: VisualContextDeliveryStatus = deliveredImageParts >= expectedImageParts
    ? "delivered"
    : deliveredImageParts > 0
    ? "partially_delivered"
    : receiptOwnsExpectedPayload && receipt?.omissionReason === "provider_unsupported"
    ? "provider_unsupported"
    : "not_delivered";

  return {
    status,
    expectedImageParts,
    deliveredImageParts,
    omittedImageParts,
  };
}
