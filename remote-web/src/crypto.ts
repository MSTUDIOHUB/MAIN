import {
  buildRemoteCipherAad,
  buildRemoteHkdfInfo,
  REMOTE_PROTOCOL_VERSION,
  type RemoteCipherFrame,
  type RemoteDirection,
  type RemoteRole,
} from "./protocol";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const binary = atob(normalized + "=".repeat(padLen));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function deriveAesKey(
  secretBytes: Uint8Array,
  roomId: string,
  dir: RemoteDirection,
  pairing: boolean,
): Promise<CryptoKey> {
  if (secretBytes.length !== 32) {
    throw new Error("Invalid key length");
  }
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(secretBytes),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(encoder.encode(roomId)),
      info: toArrayBuffer(encoder.encode(buildRemoteHkdfInfo(dir, pairing))),
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export function makeNonce(prefix: Uint8Array, seq: number): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce.set(prefix.slice(0, 4), 0);
  new DataView(nonce.buffer).setBigUint64(4, BigInt(seq), false);
  return nonce;
}

export async function encryptCipherFrame(input: {
  secret: Uint8Array;
  roomId: string;
  fromRole: RemoteRole;
  phoneId: string;
  dir: RemoteDirection;
  seq: number;
  epoch: number;
  noncePrefix: Uint8Array;
  pairing: boolean;
  payload: unknown;
}): Promise<RemoteCipherFrame> {
  const key = await deriveAesKey(input.secret, input.roomId, input.dir, input.pairing);
  const nonce = makeNonce(input.noncePrefix, input.seq);
  const aad = buildRemoteCipherAad({
    v: REMOTE_PROTOCOL_VERSION,
    roomId: input.roomId,
    fromRole: input.fromRole,
    phoneId: input.phoneId,
    dir: input.dir,
    seq: input.seq,
    epoch: input.epoch,
  });
  const plaintext = encoder.encode(JSON.stringify(input.payload));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(encoder.encode(aad)) },
      key,
      toArrayBuffer(plaintext),
    ),
  );
  return {
    type: "cipher",
    v: REMOTE_PROTOCOL_VERSION,
    roomId: input.roomId,
    fromRole: input.fromRole,
    phoneId: input.phoneId,
    dir: input.dir,
    seq: input.seq,
    epoch: input.epoch,
    nonceB64: bytesToBase64Url(nonce),
    ciphertextB64: bytesToBase64Url(ciphertext),
  };
}

export async function decryptCipherFrame<T = unknown>(input: {
  secret: Uint8Array;
  expectedRoomId: string;
  expectedFromRole: RemoteRole;
  expectedPhoneId: string;
  expectedDir: RemoteDirection;
  minSeqExclusive: number;
  pairing: boolean;
  frame: RemoteCipherFrame;
}): Promise<T> {
  const { frame } = input;
  if (frame.v !== REMOTE_PROTOCOL_VERSION) {
    throw new Error("protocol_version_mismatch");
  }
  if (
    frame.roomId !== input.expectedRoomId ||
    frame.fromRole !== input.expectedFromRole ||
    frame.phoneId !== input.expectedPhoneId ||
    frame.dir !== input.expectedDir
  ) {
    throw new Error("cipher_header_mismatch");
  }
  if (frame.seq <= input.minSeqExclusive) {
    throw new Error("replay_or_out_of_order");
  }
  const nonce = base64UrlToBytes(frame.nonceB64);
  if (nonce.length !== 12) {
    throw new Error("invalid_nonce_length");
  }
  const ciphertext = base64UrlToBytes(frame.ciphertextB64);
  const key = await deriveAesKey(
    input.secret,
    input.expectedRoomId,
    input.expectedDir,
    input.pairing,
  );
  const aad = buildRemoteCipherAad({
    v: frame.v,
    roomId: frame.roomId,
    fromRole: frame.fromRole,
    phoneId: frame.phoneId,
    dir: frame.dir,
    seq: frame.seq,
    epoch: frame.epoch,
  });
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(encoder.encode(aad)) },
      key,
      toArrayBuffer(ciphertext),
    ),
  );
  return JSON.parse(decoder.decode(plain)) as T;
}

export function randomPrefix4(): Uint8Array {
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  return buf;
}

export function randomCommandId(prefix = "cmd"): string {
  const buf = new Uint8Array(8);
  crypto.getRandomValues(buf);
  return `${prefix}_${bytesToBase64Url(buf)}`;
}
