import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));

test("LAN packaging uses the mobile entry and just the public PWA files without a nested npm install", async t => {
  const scratch = path.join(repo, "test-results");
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, "lan-bundle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const relay = path.join(root, "cloud-gateway/remote-relay/public");
  const mobile = path.join(root, "remote-web");
  const dist = path.join(mobile, "dist");
  for (const file of ["scripts/build-remote-lan.mjs", "remote-web/index.html", "remote-web/tsconfig.json",
    "remote-web/vite.config.ts", "remote-web/src", "remote-web/public", "public/engine-logos"]) {
    await cp(path.join(repo, file), path.join(root, file), { recursive: true });
  }
  await symlink(path.join(repo, "src"), path.join(root, "src"), "junction");
  const secret = "PRIVATE_LAN_BUILD_FIXTURE";
  for (const directory of [relay, dist, path.join(root, "dist")]) {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "index.html"), secret);
  }
  await writeFile(path.join(mobile, ".env.lan"), "VITE_LOCAL_SETTING=" + secret);
  await writeFile(path.join(mobile, "public/private.js"), secret);
  await writeFile(path.join(mobile, "src/main.tsx"),
    `\nconsole.log(import.meta.env.MODE === 'lan' && import.meta.env.PROD ? 'mode-lan' : 'wrong-mode',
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
  assert.ok(names.includes("engine-logos/NOTICE.txt"));
  assert.ok(!names.includes("sw.js"));
  assert.ok(contents.some(buffer => buffer.includes("mode-lan")));
  const output = await readdir(dist);
  assert.ok(!output.includes("private.js") && !output.includes("sw.js"));
  for (const directory of [relay, path.join(root, "dist")]) {
    assert.equal(await readFile(path.join(directory, "index.html"), "utf8"), secret);
  }
});
