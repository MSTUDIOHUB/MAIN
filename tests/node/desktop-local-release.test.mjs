import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  prepareDesktopPublication,
  publishDesktopRelease,
  verifyDesktopAssets,
} from "../../scripts/release-desktop-publish.mjs";

const REPO = "MSTUDIOHUB/MAIN";
const VERSION = "2.5.2";
const TAG = `v${VERSION}`;
const SHA = "1".repeat(40);
const OTHER_SHA = "2".repeat(40);
const MAC_UPDATER = `MAIN_${VERSION}_updater_darwin_aarch64.app.tar.gz`;
const WINDOWS_UPDATER = `MAIN_${VERSION}_updater_windows_x86_64.exe`;
const UPDATERS = [MAC_UPDATER, WINDOWS_UPDATER];
const NOTES = `# MAIN ${VERSION}\n\nDesktop release.\n`;
const KEY = "example-minisign-public-key";
const SIGNATURE = "untrusted comment: signature fixture\nencoded-signature\n";
const ENCODED_SIGNATURE = Buffer.from(SIGNATURE).toString("base64");

function result(stdout = "", status = 0) {
  return { stdout, stderr: "", status };
}

async function makePackages(t) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "main-publish-fixture-"));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const assetsDir = path.join(rootDir, "assets");
  await fs.mkdir(assetsDir);
  await fs.mkdir(path.join(rootDir, "src-tauri"));
  await fs.writeFile(path.join(rootDir, "src-tauri", "tauri.conf.json"), JSON.stringify({
    version: VERSION,
    plugins: { updater: { pubkey: Buffer.from(`untrusted comment: public key fixture\n${KEY}\n`).toString("base64") } },
  }));
  const platform = name => ({ signature: ENCODED_SIGNATURE, url: `https://github.com/${REPO}/releases/download/${TAG}/${name}` });
  const manifest = {
    version: VERSION,
    notes: NOTES,
    pub_date: "2026-12-08T00:00:00Z",
    platforms: {
      "darwin-aarch64": platform(MAC_UPDATER),
      "darwin-aarch64-app": platform(MAC_UPDATER),
      "windows-x86_64": platform(WINDOWS_UPDATER),
      "windows-x86_64-nsis": platform(WINDOWS_UPDATER),
    },
  };
  const contents = {
    [`MAIN_${VERSION}_macOS_apple_silicon.zip`]: "macOS portable ZIP fixture",
    [`MAIN_${VERSION}_windows_x64.zip`]: "Windows portable ZIP fixture",
    [MAC_UPDATER]: "macOS updater fixture",
    [WINDOWS_UPDATER]: "Windows updater fixture",
    [`${MAC_UPDATER}.sig`]: `${ENCODED_SIGNATURE}\n`,
    [`${WINDOWS_UPDATER}.sig`]: `${ENCODED_SIGNATURE}\n`,
    "release_notes.md": NOTES,
    "latest.json": JSON.stringify(manifest),
  };
  const assets = await Promise.all(Object.entries(contents).map(async ([name, bytes]) => {
    const file = path.join(assetsDir, name);
    await fs.writeFile(file, bytes);
    return { file, name, size: Buffer.byteLength(bytes), digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
  }));
  return { rootDir, assetsDir, assets, notesPath: path.join(assetsDir, "release_notes.md") };
}

function makeReleaseRemote({ head = SHA, remoteMain = SHA, status = "", tagSha = null, annotated = false,
  preexisting = [], stableVersions = ["v2.5.1"], draftOverrides = {} } = {}) {
  const calls = [];
  const mutations = [];
  let published = false;
  let releases = preexisting;
  const ref = `refs/tags/${TAG}`;

  const run = (command, args, options) => {
    calls.push({ command, args, options });
    if (command === "git") {
      const [verb] = args;
      if (verb === "rev-parse") return result(`${head}\n`);
      if (verb === "status") return result(status);
      if (verb === "ls-remote") {
        assert.ok(args.includes(ref));
        assert.ok(args.includes(`${ref}^{}`));
        const resolvedTag = tagSha || (published ? SHA : null);
        if (!resolvedTag) return result("", 2);
        const output = annotated
          ? `${OTHER_SHA}\t${ref}\n${resolvedTag}\t${ref}^{}\n`
          : `${resolvedTag}\t${ref}\n`;
        return result(output);
      }
    }
    assert.equal(command, "gh");
    if (args[0] === "api") {
      if (args[1] === `repos/${REPO}/commits/main`) return result(`${remoteMain}\n`);
      assert.equal(args[1], `repos/${REPO}/releases?per_page=100`);
      assert.ok(args.includes("--paginate"));
      const filter = args.at(-1);
      if (filter.includes(".draft == false")) return result(stableVersions.join("\n"));
      assert.ok(filter.includes(JSON.stringify(TAG)));
      return result(releases.map(release => JSON.stringify(release)).join("\n"));
    }
    const [verb, operation, tag] = args;
    assert.equal(verb, "release");
    assert.equal(tag, TAG);
    mutations.push(args);
    if (operation === "create") {
      const assetPaths = args.slice(3, args.indexOf("--repo"));
      releases = [{
        draft: true,
        prerelease: args.includes("--prerelease=true"),
        target_commitish: args[args.indexOf("--target") + 1],
        body: readFileSync(args[args.indexOf("--notes-file") + 1], "utf8"),
        assets: assetPaths.map(file => {
          const contents = readFileSync(file);
          return { name: path.basename(file), state: "uploaded", size: contents.length,
            digest: `sha256:${createHash("sha256").update(contents).digest("hex")}` };
        }),
        ...draftOverrides,
      }];
    } else {
      assert.equal(operation, "edit");
      assert.equal(releases.length, 1);
      releases[0].draft = false;
      published = true;
    }
    return result();
  };

  return { run, calls, mutations };
}

function releaseOptions(packages, run, overrides = {}) {
  return { ...packages, run, repo: REPO, tag: TAG, version: VERSION, sourceSha: SHA,
    draft: false, prerelease: false, ...overrides };
}

test("desktop publication preflight pins the clean checkout to the remote main SHA", async t => {
  const { rootDir } = await makePackages(t);
  const clean = makeReleaseRemote();
  assert.equal(await prepareDesktopPublication({ rootDir, run: clean.run, repo: REPO, tag: TAG }), SHA);
  assert.equal(clean.mutations.length, 0);
  assert.ok(clean.calls.some(({ command, args }) => command === "gh" && args[1] === `repos/${REPO}/commits/main`));

  const dirty = makeReleaseRemote({ status: " M package.json\n" });
  await assert.rejects(async () => prepareDesktopPublication({ rootDir, run: dirty.run, repo: REPO, tag: TAG }), /clean checkout/);
  assert.ok(dirty.calls.every(call => call.command === "git"));

  const outdated = makeReleaseRemote({ remoteMain: OTHER_SHA });
  await assert.rejects(async () => prepareDesktopPublication({ rootDir, run: outdated.run, repo: REPO, tag: TAG }), /current main commit/);
  assert.equal(outdated.mutations.length, 0);
});

test("desktop publication refuses an existing release or a tag attached to another commit", async t => {
  const packages = await makePackages(t);
  const changedCheckout = makeReleaseRemote({ head: OTHER_SHA });
  await assert.rejects(publishDesktopRelease(releaseOptions(packages, changedCheckout.run)), /clean checkout/);
  assert.equal(changedCheckout.mutations.length, 0);

  for (const draft of [false, true]) {
    const existing = makeReleaseRemote({ preexisting: [{ draft }] });
    await assert.rejects(publishDesktopRelease(releaseOptions(packages, existing.run)), /already exists/);
    assert.equal(existing.mutations.length, 0);
  }
  const conflicting = makeReleaseRemote({ tagSha: OTHER_SHA });
  await assert.rejects(publishDesktopRelease(releaseOptions(packages, conflicting.run)), /different commit/);
  assert.equal(conflicting.mutations.length, 0);
});

test("desktop asset verification decodes Tauri signatures and records exact SHA-256 digests", async t => {
  const packages = await makePackages(t);
  const verified = [];
  const run = (command, args) => {
    assert.equal(command, "minisign");
    const [mode, file, signatureFlag, signaturePath, keyFlag, key] = args;
    assert.equal(mode, "-Vm");
    assert.equal(signatureFlag, "-x");
    assert.equal(keyFlag, "-P");
    assert.equal(key, KEY);
    assert.equal(readFileSync(signaturePath, "utf8"), SIGNATURE);
    verified.push(path.basename(file));
    return result();
  };
  const assets = await verifyDesktopAssets({ ...packages, run, version: VERSION });
  assert.deepEqual(verified.sort(), [...UPDATERS].sort());
  assert.deepEqual(assets.sort((a, b) => a.name.localeCompare(b.name)), packages.assets.sort((a, b) => a.name.localeCompare(b.name)));
  assert.equal((await fs.readdir(packages.assetsDir)).length, 8);
});

test("desktop publication promotes only a verified draft of the pinned source", async t => {
  const packages = await makePackages(t);
  const remote = makeReleaseRemote({ tagSha: SHA, annotated: true });
  await publishDesktopRelease(releaseOptions(packages, remote.run));
  const [create, edit] = remote.mutations;
  assert.equal(remote.mutations.length, 2);
  assert.deepEqual(create.slice(0, 3), ["release", "create", TAG]);
  assert.deepEqual(create.slice(3, create.indexOf("--repo")), packages.assets.map(asset => asset.file));
  assert.ok(create.includes("--draft"));
  assert.ok(create.includes("--verify-tag"));
  assert.equal(create[create.indexOf("--target") + 1], SHA);

  const creationIndex = remote.calls.findIndex(call => call.args === create);
  const promotionIndex = remote.calls.findIndex(call => call.args === edit);
  assert.ok(remote.calls.slice(creationIndex + 1, promotionIndex).some(({ command, args }) =>
    command === "gh" && args[0] === "api" && args.at(-1).includes(JSON.stringify(TAG))));
  assert.deepEqual(edit.slice(0, 3), ["release", "edit", TAG]);
  assert.ok(edit.includes("--draft=false"));
  assert.ok(edit.includes("--latest=true"));
  assert.ok(edit.includes("--verify-tag"));
  assert.equal(edit[edit.indexOf("--tag") + 1], TAG);
  assert.equal(edit[edit.indexOf("--target") + 1], SHA);
  assert.ok(remote.calls.slice(promotionIndex + 1).some(({ command, args }) => command === "git" && args[0] === "ls-remote"));
});

test("desktop publication cannot replace latest with an older stable version", async t => {
  const packages = await makePackages(t);
  const remote = makeReleaseRemote({ stableVersions: ["v2.5.10"] });
  assert.throws(() => prepareDesktopPublication({ ...packages, run: remote.run, repo: REPO, tag: TAG }), /must be newer than v2\.5\.10/);
  assert.equal(remote.mutations.length, 0);

  await assert.rejects(publishDesktopRelease(releaseOptions(packages, remote.run)), /must be newer than v2\.5\.10/);
  assert.deepEqual(remote.mutations.map(args => args[1]), ["create"]);
});

test("desktop publication leaves a draft unpublished when an uploaded asset digest differs", async t => {
  const packages = await makePackages(t);
  const assets = packages.assets.map(asset => ({ ...asset, state: "uploaded" }));
  assets[0].digest = `sha256:${"0".repeat(64)}`;
  const remote = makeReleaseRemote({ draftOverrides: { assets } });
  await assert.rejects(publishDesktopRelease(releaseOptions(packages, remote.run)), /SHA-256 digests do not match/);
  assert.deepEqual(remote.mutations.map(args => args[1]), ["create"]);
});

test("desktop publication leaves an explicit draft unpublished and never promotes a prerelease as latest", async t => {
  const packages = await makePackages(t);
  const draft = makeReleaseRemote({ stableVersions: [TAG] });
  await publishDesktopRelease(releaseOptions(packages, draft.run, { draft: true }));
  assert.deepEqual(draft.mutations.map(args => args[1]), ["create"]);
  assert.ok(draft.mutations[0].includes("--draft"));

  const prerelease = makeReleaseRemote({ stableVersions: [TAG] });
  await publishDesktopRelease(releaseOptions(packages, prerelease.run, { prerelease: true }));
  assert.deepEqual(prerelease.mutations.map(args => args[1]), ["create", "edit"]);
  assert.ok(prerelease.mutations[0].includes("--prerelease=true"));
  assert.ok(!prerelease.mutations[0].includes("--verify-tag"));
  assert.ok(prerelease.mutations[1].includes("--prerelease=true"));
  assert.ok(prerelease.mutations[1].includes("--latest=false"));
});
