import {
  REMOTE_MAX_FRAME_BYTES,
  type RemoteAppDesktopToPhone,
  type RemoteAppPhoneToDesktop,
  type RemoteChunk,
} from "./protocol";

// Keep the existing authenticated envelope. Reserve room for routing metadata,
// the authentication tag and base64 expansion of the final encrypted frame.
const MAX_PLAIN = Math.floor((REMOTE_MAX_FRAME_BYTES - 2048) * 3 / 4) - 16;
const CHUNK_BYTES = 60 * 1024;
const MAX_MESSAGE = 16 * 1024 * 1024;
export class RemoteMessageTooLarge extends Error {}
const encoder = new TextEncoder();
type Message = RemoteAppDesktopToPhone | RemoteAppPhoneToDesktop;

function encode(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export function splitRemotePayload<T extends Message>(payload: T): (T | RemoteChunk)[] {
  const bytes = encoder.encode(JSON.stringify(payload));
  if (bytes.length <= MAX_PLAIN) return [payload];
  if (bytes.length > MAX_MESSAGE) throw new RemoteMessageTooLarge("消息超过 16 MiB，请缩小请求范围");
  const id = crypto.randomUUID();
  const count = Math.ceil(bytes.length / CHUNK_BYTES);
  return Array.from({ length: count }, (_, index) => ({
    type: "chunk", id, index, count,
    data: encode(bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES)),
  }));
}

// Each direction is serialized per paired device. Never combine partial data
// across sockets, or pass an incomplete command on to the dispatcher.
export class RemoteFrameAssembler {
  private current?: { id: string; count: number; parts: Uint8Array[]; bytes: number; at: number };

  reset() {
    this.current = undefined;
  }

  accept<T extends Message>(payload: T): Exclude<T, RemoteChunk> | null {
    if (payload.type !== "chunk") {
      this.reset();
      return payload as Exclude<T, RemoteChunk>;
    }
    const { id, index, count, data } = payload;
    if (index === 0) this.current = { id, count, parts: [], bytes: 0, at: Date.now() };
    const pending = this.current;
    try {
      if (!pending || !Number.isSafeInteger(count) || count < 2 ||
          count > Math.ceil(MAX_MESSAGE / CHUNK_BYTES) ||
          typeof id !== "string" || !id || id.length > 64 ||
          id !== pending.id || count !== pending.count || index !== pending.parts.length ||
          Date.now() - pending.at > 120_000 || typeof data !== "string" ||
          !data.length || data.length > CHUNK_BYTES * 4 / 3) {
        throw new Error("消息分片不完整，请重新同步");
      }
      const part = Uint8Array.from(atob(data), c => c.charCodeAt(0));
      pending.bytes += part.length;
      if (pending.bytes > MAX_MESSAGE) throw new Error("消息过大");
      pending.parts.push(part);
      if (index + 1 < count) return null;
      this.reset();
      const bytes = new Uint8Array(pending.bytes);
      let offset = 0;
      for (const chunk of pending.parts) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      const message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (!message || typeof message.type !== "string" || message.type === "chunk") {
        throw new Error("无效的同步消息");
      }
      return message;
    } catch (error) {
      this.reset();
      throw error;
    }
  }
}
