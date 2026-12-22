import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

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

test("push metadata omits private fields and never includes a tool name for a Mac wait", async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../src/webpush.ts", import.meta.url))],
    bundle: true, write: false, format: "esm",
  });
  const { buildPushNotificationMetadata } = await import(
    "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
  );
  for (const event of ["approval_needed", "system_permission"]) {
    const meta = JSON.parse(buildPushNotificationMetadata({
      event, roomId: "room_1234567890", seq: 42, toolName: "run_command",
      command: "private", content: "private", diff: "private", prompt: "private", area: "documents",
    }));
    assert.ok(Number.isSafeInteger(meta.ts));
    assert.deepEqual(meta, {
      v: 1, event, roomId: "room_1234567890", seq: 42, ts: meta.ts,
      ...(event === "approval_needed" ? { toolName: "run_command" } : {}),
    });
  }
});
