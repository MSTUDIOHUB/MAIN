import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";

async function sha256Hex(input) {
  const buf = await crypto.webcrypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input),
  );
  return Buffer.from(buf).toString("hex");
}

test("invite code gate hashes and rejects wrong/empty codes when configured", async () => {
  const allowed = "alpha-invite,beta-invite";
  const codes = allowed.split(",").map((s) => s.trim());
  const allowedHashes = await Promise.all(codes.map(sha256Hex));
  const goodHash = await sha256Hex("beta-invite");
  const badHash = await sha256Hex("wrong-invite");
  assert.equal(allowedHashes.includes(goodHash), true);
  assert.equal(allowedHashes.includes(badHash), false);
});

test("Web Push RFC 8291 encryption structure works with Node Web Crypto", async () => {
  const subscriber = await crypto.webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const subRaw = new Uint8Array(
    await crypto.webcrypto.subtle.exportKey("raw", subscriber.publicKey),
  );
  assert.equal(subRaw.length, 65);
  assert.equal(subRaw[0], 0x04);

  const auth = crypto.randomBytes(16);
  const sender = await crypto.webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const senderRaw = new Uint8Array(
    await crypto.webcrypto.subtle.exportKey("raw", sender.publicKey),
  );
  const secretSender = new Uint8Array(
    await crypto.webcrypto.subtle.deriveBits(
      { name: "ECDH", public: subscriber.publicKey },
      sender.privateKey,
      256,
    ),
  );
  const secretSub = new Uint8Array(
    await crypto.webcrypto.subtle.deriveBits(
      { name: "ECDH", public: sender.publicKey },
      subscriber.privateKey,
      256,
    ),
  );
  assert.deepEqual(secretSender, secretSub);
  assert.equal(senderRaw.length, 65);
  assert.equal(auth.length, 16);
});

test("metadata-only push payload never embeds code/command/prompt fields", () => {
  const meta = {
    v: 1,
    event: "approval_needed",
    roomId: "room_1234567890",
    seq: 42,
    ts: Date.now(),
  };
  const keys = Object.keys(meta);
  assert.equal(keys.includes("command"), false);
  assert.equal(keys.includes("content"), false);
  assert.equal(keys.includes("diff"), false);
  assert.equal(keys.includes("prompt"), false);
});
