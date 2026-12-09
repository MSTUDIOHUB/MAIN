import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { APP_NAME, UPDATER_PLATFORM_ASSETS, parseAppVersion } from "./release_tools.mjs";

function gitOutput(run, rootDir, args) {
  return run("git", args, { cwd: rootDir, stdio: "pipe" }).stdout.trim();
}

function checkCheckout({ rootDir, run, sourceSha }) {
  const head = gitOutput(run, rootDir, ["rev-parse", "HEAD"]);
  if ((sourceSha && sourceSha !== head) || gitOutput(run, rootDir, ["status", "--porcelain"])) {
    throw new Error("Publishing requires a clean checkout of the commit being built.");
  }
  return head;
}

function releasesForTag(run, repo, tag) {
  const filter = `.[] | select(.tag_name == ${JSON.stringify(tag)})`;
  const { stdout } = run("gh", ["api", `repos/${repo}/releases?per_page=100`, "--paginate", "--jq", filter], { stdio: "pipe" });
  return stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function checkTag(run, repo, tag, sourceSha) {
  const ref = `refs/tags/${tag}`;
  const result = run("git", ["ls-remote", "--exit-code", "--tags", `https://github.com/${repo}.git`, ref, `${ref}^{}`], {
    stdio: "pipe", allowFailure: true,
  });
  if (result.status === 2) return false;
  if (result.status !== 0) throw new Error(`Could not verify the remote tag ${tag}: ${result.stderr.trim()}`);
  const refs = new Map(result.stdout.trim().split("\n").map(line => {
    const [sha, name] = line.split("\t");
    return [name, sha];
  }));
  if ((refs.get(`${ref}^{}`) || refs.get(ref)) !== sourceSha) {
    throw new Error(`Remote tag ${tag} already exists at a different commit.`);
  }
  return true;
}

function requireUnusedRelease(run, repo, tag) {
  if (releasesForTag(run, repo, tag).length > 0) {
    throw new Error(`Release ${tag} already exists in ${repo}. Review the existing release or draft before retrying.`);
  }
}

function checkNewStableVersion(run, repo, version) {
  const filter = ".[] | select(.draft == false and .prerelease == false) | .tag_name";
  const { stdout } = run("gh", ["api", `repos/${repo}/releases?per_page=100`, "--paginate", "--jq", filter], { stdio: "pipe" });
  const { major, minor, patch } = parseAppVersion(version);
  for (const tag of stdout.split(/\s+/).filter(tag => /^v\d+\.\d+\.\d+$/.test(tag))) {
    const previous = parseAppVersion(tag.slice(1));
    const ordering = major - previous.major || minor - previous.minor || patch - previous.patch;
    if (ordering <= 0) throw new Error(`Stable release v${version} must be newer than ${tag}.`);
  }
}

export function prepareDesktopPublication({ rootDir, repo, tag, draft, prerelease, run }) {
  const sourceSha = checkCheckout({ rootDir, run });
  const { stdout } = run("gh", ["api", `repos/${repo}/commits/main`, "--jq", ".sha"], { stdio: "pipe" });
  if (sourceSha !== stdout.trim()) throw new Error(`Publish from the current main commit in ${repo}.`);
  requireUnusedRelease(run, repo, tag);
  checkTag(run, repo, tag, sourceSha);
  if (!draft && !prerelease) checkNewStableVersion(run, repo, tag.slice(1));
  return sourceSha;
}

export async function verifyDesktopAssets({ rootDir, assetsDir, version, run }) {
  const updaterNames = UPDATER_PLATFORM_ASSETS.map(({ fileName }) => fileName({ appName: APP_NAME, version }));
  const config = JSON.parse(await fs.readFile(path.join(rootDir, "src-tauri", "tauri.conf.json"), "utf8"));
  const publicKey = Buffer.from(config.plugins.updater.pubkey, "base64").toString("utf8").trimEnd().split("\n").at(-1);
  for (const name of updaterNames) {
    const file = path.join(assetsDir, name);
    const signature = Buffer.from((await fs.readFile(`${file}.sig`, "utf8")).trim(), "base64");
    const decodedSignature = `${file}.minisig`;
    await fs.writeFile(decodedSignature, signature, { flag: "wx" });
    try {
      run("minisign", ["-Vm", file, "-x", decodedSignature, "-P", publicKey, "-q"]);
    } finally {
      await fs.unlink(decodedSignature);
    }
  }

  const names = [
    `${APP_NAME}_${version}_macOS_apple_silicon.zip`,
    `${APP_NAME}_${version}_windows_x64.zip`,
    ...updaterNames.flatMap(name => [name, `${name}.sig`]),
    "latest.json",
    "release_notes.md",
  ];
  return Promise.all(names.map(async name => {
    const file = path.join(assetsDir, name);
    const { size } = await fs.stat(file);
    if (!size) throw new Error(`Empty desktop release asset: ${name}`);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return { file, name, size, digest: `sha256:${hash.digest("hex")}` };
  }));
}

function checkUploadedAssets(remote, assets) {
  const matches = remote.length === assets.length && assets.every(expected => remote.some(asset => (
    asset.state === "uploaded" && asset.name === expected.name && asset.size === expected.size && asset.digest === expected.digest
  )));
  if (!matches) throw new Error("The GitHub draft asset list or SHA-256 digests do not match the local packages.");
}

export async function publishDesktopRelease({ rootDir, repo, tag, version, sourceSha, assets, notesPath, draft, prerelease, run }) {
  checkCheckout({ rootDir, run, sourceSha });
  requireUnusedRelease(run, repo, tag);
  const verifyTag = checkTag(run, repo, tag, sourceSha) ? ["--verify-tag"] : [];
  run("gh", ["release", "create", tag, ...assets.map(asset => asset.file), "--repo", repo,
    "--target", sourceSha, "--title", `${APP_NAME} ${version}`, "--notes-file", notesPath,
    "--draft", `--prerelease=${prerelease}`, ...verifyTag]);

  const releases = releasesForTag(run, repo, tag);
  const release = releases[0];
  const notes = await fs.readFile(notesPath, "utf8");
  if (releases.length !== 1 || !release.draft || release.target_commitish !== sourceSha ||
      release.prerelease !== prerelease || release.body.trimEnd() !== notes.trimEnd()) {
    throw new Error(`GitHub draft ${tag} does not match this build's source and release notes.`);
  }
  checkUploadedAssets(release.assets, assets);
  if (draft) return;

  if (!prerelease) checkNewStableVersion(run, repo, version);
  const promotionTag = checkTag(run, repo, tag, sourceSha) ? ["--tag", tag, "--verify-tag"] : [];
  run("gh", ["release", "edit", tag, "--repo", repo, "--target", sourceSha, "--draft=false",
    `--prerelease=${prerelease}`, `--latest=${!prerelease}`, ...promotionTag]);
  if (!checkTag(run, repo, tag, sourceSha)) throw new Error(`Could not confirm the published tag ${tag}.`);
}
