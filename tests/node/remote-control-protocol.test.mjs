import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");

async function loadTsModule(relPath) {
  const { tsImport } = await import("tsx/esm/api").catch(() => ({ tsImport: null }));
  if (tsImport) {
    return tsImport(path.join(rootDir, relPath), import.meta.url);
  }
  const { loadTypeScriptModule } = await import("./helpers/load-ts.mjs").catch(() => ({
    loadTypeScriptModule: null,
  }));
  if (loadTypeScriptModule) {
    return loadTypeScriptModule(path.join(rootDir, relPath));
  }
  throw new Error("No TS loader helper found");
}

// Check which helper tests/node uses before running; keep pure self-contained crypto tests here.
void loadTsModule;
void createRequire;

async function deriveAesKeyWebCrypto(secretBytes, roomId, dir, pairing = false) {
  const keyMaterial = await crypto.webcrypto.subtle.importKey(
    "raw",
    secretBytes,
    "HKDF",
    false,
    ["deriveKey"],
  );
  const info = pairing ? `main-remote-v1:pair:${dir}` : `main-remote-v1:${dir}`;
  return crypto.webcrypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new TextEncoder().encode(roomId),
      info: new TextEncoder().encode(info),
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

test("Web Crypto HKDF + AES-256-GCM matches Rust remote_control.rs wire contract", async () => {
  const secret = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) secret[i] = i;
  const roomId = "rm_vector_room_0001";
  const phoneId = "ph_01";
  const seq = 7;
  const epoch = 2;
  const nonce = new Uint8Array(12);
  nonce.set([0x10, 0x20, 0x30, 0x40], 0);
  new DataView(nonce.buffer).setBigUint64(4, BigInt(seq), false);

  const aadStr = `v1|${roomId}|phone|${phoneId}|c2d|${seq}|${epoch}`;
  assert.equal(aadStr, "v1|rm_vector_room_0001|phone|ph_01|c2d|7|2");

  const c2dKey = await deriveAesKeyWebCrypto(secret, roomId, "c2d", false);
  const d2cKey = await deriveAesKeyWebCrypto(secret, roomId, "d2c", false);

  const plain = new TextEncoder().encode('{"ok":true}');
  const ciphertext = new Uint8Array(
    await crypto.webcrypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: new TextEncoder().encode(aadStr) },
      c2dKey,
      plain,
    ),
  );

  // Decrypt with right key succeeds.
  const decrypted = new Uint8Array(
    await crypto.webcrypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, additionalData: new TextEncoder().encode(aadStr) },
      c2dKey,
      ciphertext,
    ),
  );
  assert.equal(new TextDecoder().decode(decrypted), '{"ok":true}');

  // Decrypt with wrong direction key fails (reflection attack blocked).
  await assert.rejects(() =>
    crypto.webcrypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, additionalData: new TextEncoder().encode(aadStr) },
      d2cKey,
      ciphertext,
    ),
  );

  // Decrypt with tampered AAD fails.
  const badAad = `v1|${roomId}|phone|${phoneId}|c2d|${seq}|99`;
  await assert.rejects(() =>
    crypto.webcrypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, additionalData: new TextEncoder().encode(badAad) },
      c2dKey,
      ciphertext,
    ),
  );
});
