import type { Env } from "./types";

const encoder = new TextEncoder();

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i += 1) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

// A configured invite always takes precedence. An empty secret alone must
// never make a private relay public, including during its first deployment.
export function registrationPolicy(env: Pick<Env, "RELAY_INVITE_CODES" | "ALLOW_OPEN_REGISTRATION">) {
  const codes = String(env.RELAY_INVITE_CODES || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const open = String(env.ALLOW_OPEN_REGISTRATION || "").trim().toLowerCase() === "true";
  const mode: "invite" | "open" | "closed" = codes.length ? "invite" : open ? "open" : "closed";
  return { mode, codes };
}

export async function verifyInviteCode(
  provided: string | undefined,
  policy: ReturnType<typeof registrationPolicy>,
): Promise<{ ok: boolean; inviteHash: string | null }> {
  if (policy.mode !== "invite") return { ok: policy.mode === "open", inviteHash: null };

  const candidate = String(provided || "").trim();
  if (!candidate) return { ok: false, inviteHash: null };
  const candidateHash = await sha256Hex(candidate);

  let matchedHash: string | null = null;
  for (const code of policy.codes) {
    const allowedHash = await sha256Hex(code);
    if (constantTimeEqual(candidateHash, allowedHash)) {
      matchedHash = allowedHash;
    }
  }
  return { ok: matchedHash !== null, inviteHash: matchedHash };
}

export function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function isValidRoomId(roomId: string): boolean {
  return /^[A-Za-z0-9_-]{12,96}$/.test(roomId);
}

export function isValidPhoneId(phoneId: string): boolean {
  return /^[A-Za-z0-9_-]{8,96}$/.test(phoneId);
}

export function isValidSha256Hex(hash: string): boolean {
  return /^[a-f0-9]{64}$/i.test(hash);
}
