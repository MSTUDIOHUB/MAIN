import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));

test("LAN and relay packaging isolate their mobile entries and public files without a nested npm install", async t => {
  const scratch = path.join(repo, "test-results");
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "lan-bundle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const relay = path.join(root, "cloud-gateway/remote-relay/public");
  const mobile = path.join(root, "remote-web");
  const dist = path.join(mobile, "dist");
  for (const file of ["scripts/build-remote-lan.mjs", "scripts/build-remote-relay.mjs",
    "cloud-gateway/remote-relay/src", "cloud-gateway/remote-relay/package.json", "remote-web/index.html", "remote-web/tsconfig.json",
    "remote-web/vite.config.ts", "remote-web/src", "remote-web/public", "public/engine-logos"]) {
    await cp(path.join(repo, file), path.join(root, file), { recursive: true });
  }
  await symlink(path.join(repo, "src"), path.join(root, "src"), "junction");
  const secret = "PRIVATE_LAN_BUILD_FIXTURE";
  for (const directory of [relay, dist, path.join(root, "dist")]) {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "index.html"), secret);
  }
  await writeFile(path.join(mobile, ".env.production"), "VITE_LOCAL_SETTING=" + secret);
  await writeFile(path.join(mobile, ".env.lan"), "VITE_LOCAL_SETTING=" + secret);
  await writeFile(path.join(mobile, "public/private.js"), secret);
  await writeFile(path.join(mobile, "src/main.tsx"),
    `\nconsole.log(import.meta.env.MODE === 'lan' && import.meta.env.PROD ? 'mode-lan' : 'mode-relay',
      import.meta.env.VITE_LOCAL_SETTING, import.meta.env.VITE_BUILD_SETTING);\n`,
    { flag: "a" });
  execFileSync(process.execPath, ["scripts/build-remote-lan.mjs"], {
    cwd: root, env: { ...process.env, NODE_ENV: "development", VITE_BUILD_SETTING: secret },
    stdio: "pipe",
  });
  const names = (await readFile(path.join(dist, ".lan-files"), "utf8")).trim().split("\n");
  const contents = await Promise.all(names.map(name => readFile(path.join(dist, name))));
  assert.ok(contents.every(buffer => !buffer.includes(secret)));
  assert.ok(names.some(name => /^assets\/FileSyntax-.+\.js$/.test(name)), "include lazy imports");
  assert.ok(names.some(name => /^assets\/visualizeWorker-[\w-]+\.js$/.test(name)), "include the same-origin preview worker");
  assert.ok(names.includes("engine-logos/NOTICE.txt"));
  assert.ok(!names.includes("sw.js"));
  assert.ok(contents.some(buffer => buffer.includes("mode-lan")));
  const output = await readdir(dist);
  assert.ok(!output.includes("private.js") && !output.includes("sw.js"));
  execFileSync(process.execPath, ["scripts/build-remote-relay.mjs"], {
    cwd: root, env: { ...process.env, NODE_ENV: "development", VITE_BUILD_SETTING: secret }, stdio: "pipe",
  });
  const { worker, assets } = JSON.parse(await readFile(path.join(relay, "../dist/embedded.json"), "utf8"));
  assert.ok(worker.includes("cloudflare:workers") && worker.includes("RemoteRoom"));
  assert.ok(!worker.includes(secret));
  assert.ok(assets["/index.html"] && assets["/sw.js"] && !assets["/private.js"]);
  assert.ok(Object.keys(assets).some(name => /^\/assets\/MarkdownParser-[\w-]+\.js$/.test(name)));
  assert.ok(Object.keys(assets).some(name => /^\/assets\/FileSyntax-[\w-]+\.js$/.test(name)));
  assert.ok(Object.keys(assets).some(name => /^\/assets\/visualizeWorker-[\w-]+\.js$/.test(name)));
  let sawRelay = false;
  for (const [name, asset] of Object.entries(assets)) {
    const bytes = Buffer.from(asset.content, "base64");
    assert.ok(!bytes.includes(secret));
    sawRelay ||= bytes.includes("mode-relay");
    assert.equal(asset.size, bytes.length);
    assert.equal(asset.hash, createHash("sha256").update(bytes).update(path.extname(name)).digest("hex").slice(0, 32));
    if (name.endsWith(".js")) assert.match(asset.mime, /^text\/javascript/);
  }
  assert.equal(sawRelay, true);
  assert.deepEqual(await readdir(dist), output);
  for (const directory of [relay, path.join(root, "dist")]) {
    assert.equal(await readFile(path.join(directory, "index.html"), "utf8"), secret);
  }
});
