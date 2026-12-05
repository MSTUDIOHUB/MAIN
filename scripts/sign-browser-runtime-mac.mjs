import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const jitEntitlements = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
</dict></plist>`;

function security(args) {
  const result = spawnSync("/usr/bin/security", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) throw new Error(`Unable to prepare browser runtime code signing (${args[0]} failed)`);
  return result.stdout;
}

export async function signBrowserRuntimeMac(directory, platforms) {
  const certificate = process.env.APPLE_CERTIFICATE?.trim();
  let identity = process.env.APPLE_SIGNING_IDENTITY?.trim();
  const targets = platforms.filter((platform) => platform.startsWith("darwin-"));
  if (process.platform !== "darwin" || targets.length === 0 || (!identity && !certificate)) return;
  const temporary = await mkdtemp(path.join(tmpdir(), "main-browser-sign-"));
  let keychain;
  try {
    if (certificate) {
      const imported = path.join(temporary, "developer-id.p12");
      const password = randomUUID();
      const keychainPath = path.join(temporary, "signing.keychain-db");
      await writeFile(imported, Buffer.from(certificate, "base64"), { mode: 0o600 });
      security(["create-keychain", "-p", password, keychainPath]);
      keychain = keychainPath;
      security(["unlock-keychain", "-p", password, keychain]);
      security(["import", imported, "-k", keychain, "-P", process.env.APPLE_CERTIFICATE_PASSWORD || "", "-T", "/usr/bin/codesign"]);
      security(["set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", password, keychain]);
      const identities = security(["find-identity", "-v", "-p", "codesigning", keychain]);
      identity ||= identities.match(/^\s*\d+\)\s+([0-9a-f]{40})\s+/im)?.[1];
      if (!identity) throw new Error("No code signing identity is available for the browser runtime");
    }
    const entitlements = path.join(temporary, "browser-jit.plist");
    await writeFile(entitlements, jitEntitlements);
    const keychainArgs = keychain ? ["--keychain", keychain] : [];
    for (const platform of targets) {
      const platformDir = path.join(directory, platform);
      const chromium = path.join(platformDir, "chromium");
      const libraries = (await readdir(chromium)).filter((name) => name.endsWith(".dylib"));
      for (const file of [
        ...libraries.map((name) => path.join(chromium, name)),
        path.join(chromium, "chrome-headless-shell"),
        path.join(platformDir, "node"),
      ]) {
        const launcherEntitlements = file.endsWith(".dylib") ? [] : ["--entitlements", entitlements];
        const result = spawnSync("/usr/bin/codesign", [
          "--force", "--options", "runtime", "--timestamp", "--sign", identity,
          ...keychainArgs, ...launcherEntitlements, file,
        ], { stdio: "inherit" });
        if (result.status !== 0) throw new Error(`Browser runtime code signing failed for ${path.basename(file)}`);
      }
    }
  } finally {
    if (keychain) spawnSync("/usr/bin/security", ["delete-keychain", keychain], { stdio: "ignore" });
    await rm(temporary, { recursive: true, force: true });
  }
}
