import { base64UrlToBytes, bytesToBase64Url } from "./crypto";
import type { Env, PushEventKind, PushSubscriptionRecord } from "./types";

const encoder = new TextEncoder();

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(keyBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, toArrayBuffer(data));
  return new Uint8Array(sig);
}

async function hkdfExpandSingle(
  prk: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const block = await hmacSha256(prk, concatBytes(info, new Uint8Array([0x01])));
  return block.slice(0, length);
}

export function buildPushNotificationMetadata(input: {
  event: PushEventKind;
  roomId: string;
  seq: number;
  badge?: number;
  toolName?: string;
}): string {
  // Strictly metadata-only: never include code, commands, paths, or model replies.
  const payload: Record<string, unknown> = {
    v: 1,
    event: input.event,
    roomId: input.roomId,
    seq: input.seq,
    ts: Date.now(),
  };
  if (typeof input.badge === "number" && Number.isFinite(input.badge)) {
    payload.badge = Math.max(0, Math.floor(input.badge));
  }
  if (input.event !== "system_permission" && typeof input.toolName === "string" && input.toolName.trim()) {
    payload.toolName = input.toolName.trim().slice(0, 64);
  }
  return JSON.stringify(payload);
}

export async function encryptWebPushPayload(
  plaintextUtf8: string,
  subscriberP256dhB64Url: string,
  subscriberAuthB64Url: string,
): Promise<Uint8Array> {
  const uaPublicRaw = base64UrlToBytes(subscriberP256dhB64Url);
  const authSecret = base64UrlToBytes(subscriberAuthB64Url);
  if (uaPublicRaw.length !== 65 || uaPublicRaw[0] !== 0x04) {
    throw new Error("Invalid subscriber p256dh key");
  }
  if (authSecret.length !== 16) {
    throw new Error("Invalid subscriber auth secret");
  }

  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(uaPublicRaw),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const localKeyPair = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;

  const asPublicRaw = new Uint8Array(
    (await crypto.subtle.exportKey("raw", localKeyPair.publicKey)) as ArrayBuffer,
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaPublicKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      localKeyPair.privateKey,
      256,
    ),
  );

  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concatBytes(encoder.encode("WebPush: info\0"), uaPublicRaw, asPublicRaw);
  const ikm = await hkdfExpandSingle(prkKey, keyInfo, 32);

  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);

  const prk = await hmacSha256(salt, ikm);
  const cek = await hkdfExpandSingle(prk, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdfExpandSingle(prk, encoder.encode("Content-Encoding: nonce\0"), 12);

  const cekKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(cek),
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );

  const padded = concatBytes(encoder.encode(plaintextUtf8), new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(nonce) },
      cekKey,
      toArrayBuffer(padded),
    ),
  );

  const header = new Uint8Array(16 + 4 + 1 + asPublicRaw.length);
  header.set(salt, 0);
  const view = new DataView(header.buffer);
  view.setUint32(16, 4096, false);
  header[20] = asPublicRaw.length;
  header.set(asPublicRaw, 21);

  return concatBytes(header, ciphertext);
}

async function createVapidJwt(
  audience: string,
  subject: string,
  vapidPublicKeyB64Url: string,
  vapidPrivateKeyB64Url: string,
): Promise<string> {
  const pubRaw = base64UrlToBytes(vapidPublicKeyB64Url);
  if (pubRaw.length !== 65 || pubRaw[0] !== 0x04) {
    throw new Error("Invalid VAPID public key");
  }
  const x = bytesToBase64Url(pubRaw.slice(1, 33));
  const y = bytesToBase64Url(pubRaw.slice(33, 65));

  const privateKey = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      x,
      y,
      d: vapidPrivateKeyB64Url.trim(),
      ext: true,
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );

  const header = bytesToBase64Url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const claims = bytesToBase64Url(
    encoder.encode(JSON.stringify({ aud: audience, exp, sub: subject })),
  );
  const unsigned = `${header}.${claims}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      privateKey,
      toArrayBuffer(encoder.encode(unsigned)),
    ),
  );
  return `${unsigned}.${bytesToBase64Url(sig)}`;
}

export function isAllowedPushEndpoint(endpoint: string): boolean {
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function sendWebPush(
  env: Env,
  subscription: PushSubscriptionRecord,
  payloadJson: string,
): Promise<{ ok: boolean; status: number; gone: boolean }> {
  const pubKey = String(env.VAPID_PUBLIC_KEY || "").trim();
  const privKey = String(env.VAPID_PRIVATE_KEY || "").trim();
  const subject = String(env.VAPID_SUBJECT || "mailto:admin@mstudiohub.com").trim();
  if (!pubKey || !privKey) {
    return { ok: false, status: 0, gone: false };
  }
  if (!isAllowedPushEndpoint(subscription.endpoint)) {
    return { ok: false, status: 0, gone: true };
  }

  const endpointUrl = new URL(subscription.endpoint);
  const jwt = await createVapidJwt(endpointUrl.origin, subject, pubKey, privKey);
  const body = await encryptWebPushPayload(payloadJson, subscription.p256dh, subscription.auth);

  const response = await fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${jwt}, k=${pubKey}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "300",
      Urgency: "high",
    },
    body: toArrayBuffer(body),
  });

  const gone = response.status === 404 || response.status === 410;
  return { ok: response.ok, status: response.status, gone };
}
