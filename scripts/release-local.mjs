#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { APP_NAME, UPDATER_PLATFORM_ASSETS, parseAppVersion, readArchivedReleaseNotes, syncReleaseVersions, writeUpdaterManifest, toWindowsWixVersion } from "./release_tools.mjs";
import { prepareDesktopPublication, publishDesktopRelease, verifyDesktopAssets } from "./release-desktop-publish.mjs";
import { buildWindowsCrossAssets, ensureWindowsCrossTools } from "./release-windows-cross.mjs";

const DEFAULT_RELEASE_REPO = "MSTUDIOHUB/MAIN";
const MAC_ARM64_TARGET = "aarch64-apple-darwin";
const WINDOWS_X64_TARGET = "x86_64-pc-windows-msvc";
const RELEASE_NOTES_FILE_NAME = "release_notes.md";

function printHelp() {
  console.log(`Usage:
  npm run release:local:desktop -- <version> [--no-upload|--draft|--prerelease]
  npm run release:local:mac -- <version> [options]
  npm run release:local:windows -- <version> [options]
  npm run release:mac:upload -- <version> [options]
  npm run release:windows:x64 -- <version> [options]
  node scripts/release-local.mjs mac <version> [options]
  node scripts/release-local.mjs windows <version> [options]

Options:
  --release-repo <owner/repo>  Public downloads repo. Default: ${DEFAULT_RELEASE_REPO}
  --update-repo <owner/repo>   Public updater feed repo. Defaults to the downloads repo.
  --draft                     Create or update GitHub Releases as drafts.
  --prerelease                Mark GitHub Releases as pre-releases.
  --no-upload                 Build and stage assets without uploading.
  --skip-build                Reuse existing target artifacts and only stage/sign/upload.
  --signing-key-file <path>   Read TAURI_SIGNING_PRIVATE_KEY from a local file outside the repo.
  --signing-password-file <path>
                              Read TAURI_SIGNING_PRIVATE_KEY_PASSWORD from a local file.
  --no-merge-existing-latest  Do not merge an existing updater latest.json before upload.
  --update-existing-notes     Update existing GitHub Release notes even for Windows uploads.
  --keep-existing-notes       Keep existing notes when this version has no authored archive.
  -h, --help                  Show this help message.

Environment:
  TAURI_SIGNING_PRIVATE_KEY or TAURI_SIGNING_PRIVATE_KEY_PATH is required.
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD is only required when the key has a password.

Windows:
  Windows release builds always target ${WINDOWS_X64_TARGET}, so running inside a Windows
  ARM VM still produces packages for Windows 11 x64 users.
  Install Visual Studio Build Tools with the C++ desktop and MSVC x64 toolchain in the VM.

Desktop on Apple Silicon:
  Builds macOS and Windows x64 locally and publishes one GitHub Release.
  Prepare the version with release:bump first. Publishing uses the clean MAIN main commit.
  Split repositories, --skip-build, and the existing-asset options apply only to single-platform releases.
`);
}

function fail(message, details = "") {
  throw new Error(details.trim() ? `${message}\n${details.trim()}` : message);
}

function parseArgs(argv) {
  const [platform, ...args] = argv;
  const options = {
    platform,
    version: "",
    releaseRepo: DEFAULT_RELEASE_REPO,
    updateRepo: "",
    draft: false,
    prerelease: false,
    upload: true,
    skipBuild: false,
    mergeExistingLatest: true,
    signingKeyFile: "",
    signingPasswordFile: "",
    releaseNotesMode: "auto",
    help: false,
  };

  if (!platform || platform === "-h" || platform === "--help") {
    options.help = true;
    return options;
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }

    if ((arg === "--release-repo" || arg === "--repo") && args[index + 1]) {
      options.releaseRepo = args[index + 1];
      index += 1;
      continue;
    }

    if (arg === "--update-repo" && args[index + 1]) {
      options.updateRepo = args[index + 1];
      index += 1;
      continue;
    }

    if (arg === "--draft") {
      options.draft = true;
      continue;
    }

    if (arg === "--prerelease") {
      options.prerelease = true;
      continue;
    }

    if (arg === "--no-upload") {
      options.upload = false;
      continue;
    }

    if (arg === "--skip-build") {
      options.skipBuild = true;
      continue;
    }

    if (arg === "--signing-key-file" && args[index + 1]) {
      options.signingKeyFile = args[index + 1];
      index += 1;
      continue;
    }

    if (arg === "--signing-password-file" && args[index + 1]) {
      options.signingPasswordFile = args[index + 1];
      index += 1;
      continue;
    }

    if (arg === "--no-merge-existing-latest") {
      options.mergeExistingLatest = false;
      continue;
    }

    if (arg === "--update-existing-notes") {
      options.releaseNotesMode = "update";
      continue;
    }

    if (arg === "--keep-existing-notes") {
      options.releaseNotesMode = "keep";
      continue;
    }

    if (arg.startsWith("-")) {
      fail(`Unknown option: ${arg}`);
    }

    if (options.version) {
      fail(`Unexpected extra argument: ${arg}`);
    }

    options.version = arg;
  }

  options.updateRepo ||= options.releaseRepo;
  return options;
}

function validateOptions(options) {
  if (!["desktop", "mac", "windows"].includes(options.platform)) {
    fail(`Unsupported local release platform: ${options.platform || "(missing)"}`);
  }

  if (!options.version) {
    fail("Missing version. Use a version like 2.0.2, without the leading v.");
  }

  if (options.version.startsWith("v")) {
    fail(`Use "${options.version.slice(1)}" instead of "${options.version}". The script adds the v tag prefix.`);
  }

  try {
    const parsed = parseAppVersion(options.version);
    options.version = parsed.raw;
    if (options.platform === "desktop" && parsed.prerelease) options.prerelease = true;
  } catch (error) {
    fail(error.message);
  }

  const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
  if (!repoPattern.test(options.releaseRepo)) {
    fail(`Invalid downloads repo: ${options.releaseRepo}`);
  }
  if (!repoPattern.test(options.updateRepo)) {
    fail(`Invalid updater repo: ${options.updateRepo}`);
  }

  if (options.platform !== "windows" && (process.platform !== "darwin" || process.arch !== "arm64")) {
    fail("macOS local release assets require Apple Silicon and an arm64 Node.js runtime.");
  }

  if (options.platform === "windows" && process.platform !== "win32") {
    fail("Windows local release assets should be built inside a Windows VM or Windows machine.");
  }

  if (options.platform === "desktop") {
    if ([options.releaseRepo, options.updateRepo].some(repo => repo.toLowerCase() !== DEFAULT_RELEASE_REPO.toLowerCase())) {
      fail(`The combined desktop release publishes to ${DEFAULT_RELEASE_REPO}.`);
    }
    if (options.skipBuild || !options.mergeExistingLatest || options.releaseNotesMode !== "auto") {
      fail("The combined desktop release builds both platforms and generates a new manifest and release notes.");
    }
  }

  if (!process.env.TAURI_SIGNING_PRIVATE_KEY) {
    fail(
      "Missing Tauri updater signing environment.",
      [
        "Set TAURI_SIGNING_PRIVATE_KEY_PATH or pass --signing-key-file before running this release command.",
        "Set TAURI_SIGNING_PRIVATE_KEY_PASSWORD only if the private key has a password.",
      ].join("\n"),
    );
  }
}

function run(command, args, options = {}) {
  const isBatch = typeof command === "string" && (command.endsWith(".cmd") || command.endsWith(".bat"));
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    env: options.env,
    stdio: options.stdio || "inherit",
    shell: isBatch,
  });

  if (result.error) {
    fail(`Failed to run: ${[command, ...args].join(" ")}`, result.error.message);
  }

  if (result.status !== 0 && !options.allowFailure) {
    fail(`Command failed: ${[command, ...args].join(" ")}`, result.stderr || "");
  }

  return {
    ...result,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
  };
}

function runOutput(command, args, options = {}) {
  return run(command, args, {
    ...options,
    stdio: "pipe",
  });
}

function npmCommand() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function hasAppleSigningIdentity() {
  return Boolean(process.env.APPLE_CERTIFICATE || process.env.APPLE_SIGNING_IDENTITY);
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function resolveLocalPath(rootDir, filePath) {
  if (!filePath) {
    return "";
  }

  if (filePath === "~") {
    return process.env.HOME || process.env.USERPROFILE || filePath;
  }

  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    const homeDir = process.env.HOME || process.env.USERPROFILE;
    return homeDir ? path.join(homeDir, filePath.slice(2)) : filePath;
  }

  return path.isAbsolute(filePath) ? filePath : path.resolve(rootDir, filePath);
}

function signingKeyPath(options, rootDir) {
  let keyFile = options.signingKeyFile || process.env.TAURI_SIGNING_PRIVATE_KEY_PATH || "";
  if (!keyFile) {
    const homeDir = process.env.HOME || process.env.USERPROFILE || "";
    if (homeDir) {
      keyFile = path.join(homeDir, ".config", "main", "tauri-updater.key");
    }
  }
  return resolveLocalPath(rootDir, keyFile);
}

async function loadSigningEnvironment(options, rootDir) {
  const keyFile = signingKeyPath(options, rootDir);
  let passwordFile = options.signingPasswordFile || process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD_PATH || "";

  if (!passwordFile && keyFile) {
    const defaultPasswordFile = keyFile.replace(/\.key$/, ".pwd");
    if (await pathExists(defaultPasswordFile)) {
      passwordFile = defaultPasswordFile;
    }
  }

  if (!process.env.TAURI_SIGNING_PRIVATE_KEY && keyFile) {
    process.env.TAURI_SIGNING_PRIVATE_KEY = (await fs.readFile(keyFile, "utf8")).replace(/\r\n/g, "\n").trimEnd();
  }

  if (!process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD && passwordFile) {
    const resolvedPasswordFile = resolveLocalPath(rootDir, passwordFile);
    process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = (await fs.readFile(resolvedPasswordFile, "utf8")).trim();
  }

  if (process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD === undefined) {
    process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "";
  }

  if (process.env.TAURI_SIGNING_PRIVATE_KEY) {
    delete process.env.TAURI_SIGNING_PRIVATE_KEY_PATH;
  }
}

async function ensureUpdaterPublicKeyMatches(options, rootDir) {
  const privateKeyFile = signingKeyPath(options, rootDir);
  if (!privateKeyFile) {
    return;
  }

  const publicKeyFile = `${privateKeyFile}.pub`;
  if (!(await pathExists(publicKeyFile))) {
    return;
  }

  const generatedPublicKey = (await fs.readFile(publicKeyFile, "utf8")).trim();
  const tauriConfigPath = path.join(rootDir, "src-tauri", "tauri.conf.json");
  const tauriConfig = JSON.parse(await fs.readFile(tauriConfigPath, "utf8"));
  const configuredPublicKey = String(tauriConfig.plugins?.updater?.pubkey || "").trim();

  if (generatedPublicKey && configuredPublicKey && generatedPublicKey !== configuredPublicKey) {
    fail(
      "Updater public key mismatch.",
      [
        `Private key file: ${privateKeyFile}`,
        `Public key file:  ${publicKeyFile}`,
        `Config file:      ${tauriConfigPath}`,
        "Update plugins.updater.pubkey to the contents of the .pub file before publishing with this key.",
      ].join("\n"),
    );
  }
}

function cleanXattrs(paths, rootDir) {
  if (process.platform !== "darwin") {
    return;
  }

  for (const itemPath of paths) {
    if (spawnSync("test", ["-e", itemPath]).status === 0) {
      run("xattr", ["-cr", itemPath], { cwd: rootDir, allowFailure: true });
    }
  }
}

async function prepareMacExecutable(appPath) {
  const infoPlistPath = path.join(appPath, "Contents", "Info.plist");
  const macosDir = path.join(appPath, "Contents", "MacOS");
  const expectedName = runOutput("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleExecutable", infoPlistPath]).stdout.trim();
  const entries = await fs.readdir(macosDir, { withFileTypes: true });
  const executableFiles = [];

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }

    const filePath = path.join(macosDir, entry.name);
    const stat = await fs.stat(filePath);
    if ((stat.mode & 0o111) !== 0) {
      executableFiles.push(filePath);
    }
  }

  if (executableFiles.length !== 1) {
    fail(`Expected exactly one bundled executable in ${macosDir}, found ${executableFiles.length}.`);
  }

  const currentPath = executableFiles[0];
  const architecture = runOutput("lipo", ["-archs", currentPath]).stdout.trim();
  if (architecture !== "arm64") {
    fail(`Expected an arm64-only executable in ${appPath}, found ${architecture}.`);
  }
  const expectedPath = path.join(macosDir, expectedName);

  if (path.basename(currentPath) !== expectedName) {
    const tempPath = path.join(macosDir, `.${expectedName}.rename-tmp`);
    await fs.rm(tempPath, { force: true });
    await fs.rename(currentPath, tempPath);
    await fs.rename(tempPath, expectedPath);
  }

  await fs.chmod(expectedPath, 0o755);
}

async function signMacAppIfNeeded(appPath) {
  await prepareMacExecutable(appPath);
  cleanXattrs([appPath], path.dirname(appPath));

  if (!hasAppleSigningIdentity()) {
    run("codesign", ["--force", "--deep", "--sign", "-", appPath]);
  }

  run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
}

function buildMacTarget(rootDir, locked, env) {
  const args = ["run", "tauri", "build", "--", "--target", MAC_ARM64_TARGET, "--bundles", "app"];
  if (!hasAppleSigningIdentity()) {
    args.push("--no-sign");
  }
  if (locked) args.push("--", "--locked");
  run(npmCommand(), args, { cwd: rootDir, env });
}

function ensureRustTargets(rootDir, targets) {
  const result = runOutput("rustup", ["target", "list", "--installed"], {
    cwd: rootDir,
    allowFailure: true,
  });

  if (result.status !== 0) {
    return;
  }

  const installedTargets = new Set(result.stdout.split(/\s+/).filter(Boolean));
  const missingTargets = targets.filter((target) => !installedTargets.has(target));
  if (missingTargets.length > 0) {
    fail(
      `Missing Rust target${missingTargets.length === 1 ? "" : "s"}: ${missingTargets.join(", ")}`,
      `Install with: rustup target add ${missingTargets.join(" ")}`,
    );
  }
}

function zipMacApp({ rootDir, appPath, outputPath }) {
  run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", appPath, outputPath], { cwd: rootDir });
}

function createTarGz({ rootDir, appPath, outputPath }) {
  run("tar", ["-czf", outputPath, "-C", path.dirname(appPath), path.basename(appPath)], {
    cwd: rootDir,
    env: {
      ...process.env,
      COPYFILE_DISABLE: "1",
    },
  });
  validateMacUpdaterArchive({ rootDir, archivePath: outputPath, appName: path.basename(appPath) });
}

function listTarEntries(rootDir, archivePath) {
  const script = [
    "import sys, tarfile",
    "with tarfile.open(sys.argv[1], 'r:*') as archive:",
    "    for name in archive.getnames():",
    "        print(name)",
  ].join("\n");

  return runOutput("python3", ["-c", script, archivePath], { cwd: rootDir })
    .stdout
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function normalizeTarEntryName(entry) {
  return String(entry || "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
}

function isAppleDoubleEntry(entry) {
  const normalized = normalizeTarEntryName(entry);
  if (!normalized) {
    return false;
  }

  return (
    normalized === "__MACOSX" ||
    normalized.startsWith("__MACOSX/") ||
    normalized.split("/").some((part) => part.startsWith("._"))
  );
}

function validateMacUpdaterArchive({ rootDir, archivePath, appName }) {
  const entries = listTarEntries(rootDir, archivePath);
  const forbiddenEntries = entries.filter(isAppleDoubleEntry);

  if (forbiddenEntries.length > 0) {
    fail(
      `macOS updater archive contains AppleDouble metadata: ${archivePath}`,
      forbiddenEntries.slice(0, 20).join("\n"),
    );
  }

  const topLevelEntries = new Set(
    entries
      .map((entry) => normalizeTarEntryName(entry).split("/")[0])
      .filter(Boolean),
  );

  if (topLevelEntries.size !== 1 || !topLevelEntries.has(appName)) {
    fail(
      `macOS updater archive must contain only ${appName} at the top level: ${archivePath}`,
      [...topLevelEntries].sort().join("\n"),
    );
  }
}

async function signUpdaterArtifact(rootDir, artifactPath) {
  await fs.rm(`${artifactPath}.sig`, { force: true });
  const tauriCliPath = path.join(rootDir, "node_modules", "@tauri-apps/cli", "tauri.js");
  run(process.execPath, [tauriCliPath, "signer", "sign", artifactPath], { cwd: rootDir });
}

async function verifyMacAppVersion(appPath, expectedVersion) {
  const infoPlistPath = path.join(appPath, "Contents", "Info.plist");
  if (!(await pathExists(infoPlistPath))) {
    fail(`Missing Info.plist in app bundle: ${infoPlistPath}`);
  }

  const plistVersion = runOutput("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", infoPlistPath]).stdout.trim();
  const bundleVersion = runOutput("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleVersion", infoPlistPath]).stdout.trim();

  if (plistVersion !== expectedVersion && bundleVersion !== expectedVersion) {
    fail(
      `App bundle version mismatch in ${appPath}`,
      `Expected version: ${expectedVersion}\nFound CFBundleShortVersionString: ${plistVersion}\nFound CFBundleVersion: ${bundleVersion}\nDid you skip the build step without recompiling the new version?`
    );
  }
}

async function buildMacAssets({ rootDir, version, assetsDir, skipBuild, locked = false }) {
  cleanXattrs(
    [
      path.join(rootDir, "public", "LogoM.png"),
      path.join(rootDir, "public", "LogoM_app.svg"),
      path.join(rootDir, "public", "logoM_black.svg"),
      path.join(rootDir, "src-tauri", "icons"),
    ],
    rootDir,
  );

  if (!skipBuild) {
    ensureRustTargets(rootDir, [MAC_ARM64_TARGET]);
    const env = locked ? { ...process.env, CARGO_TARGET_DIR: path.join(rootDir, "src-tauri", "target") } : undefined;
    run("cargo", ["clean", "-p", "tauri-app", "--target", MAC_ARM64_TARGET, "--manifest-path", path.join(rootDir, "src-tauri", "Cargo.toml")], { cwd: rootDir, env });
    run(npmCommand(), ["run", "icon:app"], { cwd: rootDir });
    buildMacTarget(rootDir, locked, env);
  }

  const appPath = path.join(rootDir, "src-tauri", "target", MAC_ARM64_TARGET, "release", "bundle", "macos", `${APP_NAME}.app`);
  if (!(await pathExists(appPath))) {
    fail(`Missing macOS app bundle: ${appPath}`);
  }
  await verifyMacAppVersion(appPath, version);
  await signMacAppIfNeeded(appPath);

  const zipPath = path.join(assetsDir, `${APP_NAME}_${version}_macOS_apple_silicon.zip`);
  const updaterPath = path.join(assetsDir, `${APP_NAME}_${version}_updater_darwin_aarch64.app.tar.gz`);
  await fs.rm(zipPath, { force: true });
  await fs.rm(updaterPath, { force: true });

  zipMacApp({ rootDir, appPath, outputPath: zipPath });
  createTarGz({ rootDir, appPath, outputPath: updaterPath });
  await signUpdaterArtifact(rootDir, updaterPath);

  if (!(await pathExists(`${updaterPath}.sig`))) {
    fail(`Failed to sign macOS updater artifact: ${updaterPath}`);
  }
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function windowsReleaseDir(rootDir) {
  return path.join(rootDir, "src-tauri", "target", WINDOWS_X64_TARGET, "release");
}

async function listFilesRecursive(directoryPath) {
  const entries = await fs.readdir(directoryPath, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(entryPath)));
    } else if (entry.isFile()) {
      files.push(entryPath);
    }
  }

  return files;
}

async function findLatestNsisInstaller(rootDir) {
  const candidateDirs = [
    path.join(windowsReleaseDir(rootDir), "bundle", "nsis"),
    path.join(rootDir, "src-tauri", "target", "release", "bundle", "nsis"),
  ];
  let nsisDir = "";

  for (const candidateDir of candidateDirs) {
    if (await pathExists(candidateDir)) {
      nsisDir = candidateDir;
      break;
    }
  }

  if (!nsisDir) {
    fail(`Missing Windows NSIS output directory. Checked:\n${candidateDirs.join("\n")}`);
  }

  const files = await listFilesRecursive(nsisDir);
  const installers = [];
  for (const filePath of files) {
    if (!filePath.toLowerCase().endsWith(".exe") || filePath.toLowerCase().endsWith(".sig")) {
      continue;
    }
    const stat = await fs.stat(filePath);
    installers.push({ filePath, mtimeMs: stat.mtimeMs });
  }

  installers.sort((left, right) => right.mtimeMs - left.mtimeMs);

  if (installers.length === 0) {
    fail(`Missing Windows updater NSIS artifact under ${nsisDir}`);
  }

  return installers[0].filePath;
}

async function verifyWindowsExeVersion(exePath, expectedVersion) {
  if (process.platform !== "win32") {
    return;
  }

  const result = runOutput(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      `[System.Diagnostics.FileVersionInfo]::GetVersionInfo(${psQuote(exePath)}).ProductVersion`
    ],
    { stdio: "pipe" }
  );

  const fileVersion = result.stdout.trim();
  const expectedWixVersion = toWindowsWixVersion(expectedVersion);

  if (fileVersion !== expectedVersion && fileVersion !== expectedWixVersion) {
    fail(
      `Windows executable version mismatch in ${exePath}`,
      `Expected version: ${expectedVersion} (or ${expectedWixVersion})\nFound ProductVersion: ${fileVersion}\nDid you skip the build step without recompiling the new version?`
    );
  }
}

async function buildWindowsAssets({ rootDir, version, assetsDir, skipBuild }) {
  if (!skipBuild) {
    run("rustup", ["target", "add", WINDOWS_X64_TARGET], { cwd: rootDir });
    run("cargo", ["clean", "-p", "tauri-app", "--manifest-path", path.join(rootDir, "src-tauri", "Cargo.toml")], { cwd: rootDir });
    run(
      "powershell",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        "scripts/build-windows-portable.ps1",
        "-Target",
        WINDOWS_X64_TARGET,
      ],
      { cwd: rootDir },
    );
    run(npmCommand(), ["run", "tauri", "build", "--", "--target", WINDOWS_X64_TARGET, "--bundles", "nsis"], { cwd: rootDir });
  }

  const portableExe = path.join(rootDir, "src-tauri", "target", "release", "portable", `${APP_NAME}-${version}-windows-portable.exe`);
  if (!(await pathExists(portableExe))) {
    fail(`Missing Windows portable exe: ${portableExe}`);
  }
  await verifyWindowsExeVersion(portableExe, version);

  const portableZip = path.join(path.dirname(portableExe), `${APP_NAME}_${version}_windows_x64.zip`);
  if (!(await pathExists(portableZip))) {
    fail(`Missing Windows portable ZIP with browser resources: ${portableZip}`);
  }
  const zipPath = path.join(assetsDir, `${APP_NAME}_${version}_windows_x64.zip`);
  await fs.copyFile(portableZip, zipPath);

  const nsisInstaller = await findLatestNsisInstaller(rootDir);
  await verifyWindowsExeVersion(nsisInstaller, version);
  const updaterPath = path.join(assetsDir, `${APP_NAME}_${version}_updater_windows_x86_64.exe`);
  await fs.copyFile(nsisInstaller, updaterPath);
  await signUpdaterArtifact(rootDir, updaterPath);

  if (!(await pathExists(`${updaterPath}.sig`))) {
    fail(`Failed to sign Windows updater artifact: ${updaterPath}`);
  }
}

function gitText(rootDir, args) {
  const result = runOutput("git", args, { cwd: rootDir, allowFailure: true });
  return result.status === 0 ? result.stdout.trim() : "";
}

export async function writeReleaseNotes({ rootDir, version, outputPath }) {
  version = parseAppVersion(version).raw;
  const archivedNotes = await readArchivedReleaseNotes({ rootDir, version });
  if (archivedNotes !== null) {
    await fs.writeFile(outputPath, archivedNotes, "utf8");
    return { authored: true };
  }
  const latestTag = gitText(rootDir, ["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"]);
  const logRange = latestTag ? `${latestTag}..HEAD` : "-8";
  const recentCommits = gitText(rootDir, ["log", "--pretty=format:%h %s", logRange]);
  const changedSinceTag = latestTag
    ? gitText(rootDir, ["diff", "--name-status", `${latestTag}..HEAD`])
    : gitText(rootDir, ["show", "--name-status", "--format=", "--find-renames", "HEAD"]);
  const workingTreeChanges = gitText(rootDir, ["status", "--short"]);
  const commitSha = gitText(rootDir, ["rev-parse", "--short", "HEAD"]);
  const commitSubject = gitText(rootDir, ["log", "-1", "--pretty=%s"]);
  const commitBody = gitText(rootDir, ["log", "-1", "--pretty=%b"]);
  const commitAuthor = gitText(rootDir, ["log", "-1", "--pretty=%an"]);
  const commitDate = gitText(rootDir, ["log", "-1", "--date=iso-strict", "--pretty=%cd"]);
  const lines = [
    `# ${APP_NAME} ${version}`,
    "",
    "## Downloads",
    "",
    `- macOS Apple Silicon: download \`${APP_NAME}_${version}_macOS_apple_silicon.zip\``,
    `- Windows: download \`${APP_NAME}_${version}_windows_x64.zip\``,
    "",
    "## Changelog",
    "",
    commitSha ? `- Commit: \`${commitSha}\`` : "- Commit: local build",
    commitAuthor ? `- Author: ${commitAuthor}` : "",
    commitDate ? `- Date: ${commitDate}` : "",
    commitSubject ? `- Summary: ${commitSubject}` : "",
  ].filter(Boolean);

  if (latestTag || recentCommits) {
    lines.push("", "### Recent changes", "");
    if (latestTag) {
      lines.push(`Changes since \`${latestTag}\`:`);
    }
    if (recentCommits) {
      lines.push("", "```text", recentCommits, "```");
    }
  }

  if (commitBody) {
    lines.push("", "### Commit details", "", "```text", commitBody, "```");
  }

  if (changedSinceTag) {
    lines.push("", "### Changed files", "", "```text", changedSinceTag, "```");
  }

  if (workingTreeChanges) {
    lines.push("", "### Local release-time changes", "", "```text", workingTreeChanges, "```");
  }

  lines.push(
    "",
    "## Source and release boundary",
    "",
    "This release repository contains packaged desktop binaries. Source code and contribution instructions are available at https://github.com/MSTUDIOHUB/MAIN.",
  );

  await fs.writeFile(outputPath, `${lines.join("\n")}\n`, "utf8");
  return { authored: false };
}

function ensureGhReady() {
  run("gh", ["--version"], { stdio: "pipe" });
  run("gh", ["auth", "status", "--hostname", "github.com"], { stdio: "pipe" });
}

function releaseExists(tag, repo) {
  const result = run("gh", ["release", "view", tag, "--repo", repo, "--json", "tagName"], {
    stdio: "pipe",
    allowFailure: true,
  });
  return result.status === 0;
}

function releaseFlags(options) {
  const flags = [];
  if (options.draft) {
    flags.push("--draft");
  }
  if (options.prerelease) {
    flags.push("--prerelease");
  }
  return flags;
}

function createOrUpdateRelease({ tag, repo, title, notesPath, assetPaths, options, updateExistingNotes }) {
  if (releaseExists(tag, repo)) {
    if (updateExistingNotes) {
      run("gh", [
        "release",
        "edit",
        tag,
        "--repo",
        repo,
        "--title",
        title,
        "--notes-file",
        notesPath,
        `--draft=${String(options.draft)}`,
        `--prerelease=${String(options.prerelease)}`,
      ]);
    } else {
      console.log(`Keeping existing release notes for ${repo} ${tag}; uploading assets only.`);
    }

    run("gh", ["release", "upload", tag, ...assetPaths, "--repo", repo, "--clobber"]);
    return;
  }

  run("gh", [
    "release",
    "create",
    tag,
    ...assetPaths,
    "--repo",
    repo,
    "--title",
    title,
    "--notes-file",
    notesPath,
    ...releaseFlags(options),
  ]);
}

function shouldUpdateExistingNotes(options, hasAuthoredNotes) {
  if (hasAuthoredNotes) return true;
  if (options.releaseNotesMode === "update") {
    return true;
  }
  if (options.releaseNotesMode === "keep") {
    return false;
  }
  return options.platform === "mac";
}

async function downloadExistingLatestJson({ tag, updateRepo, stageDir }) {
  const latestDir = path.join(stageDir, "existing-latest");
  await fs.rm(latestDir, { recursive: true, force: true });
  await fs.mkdir(latestDir, { recursive: true });

  if (!releaseExists(tag, updateRepo)) {
    return "";
  }

  const result = run("gh", ["release", "download", tag, "--repo", updateRepo, "--pattern", "latest.json", "--dir", latestDir, "--clobber"], {
    stdio: "pipe",
    allowFailure: true,
  });

  const latestPath = path.join(latestDir, "latest.json");
  return result.status === 0 && (await pathExists(latestPath)) ? latestPath : "";
}

async function publishAssets({ rootDir, tag, stageDir, assetsDir, notesPath, options, hasAuthoredNotes }) {
  ensureGhReady();

  const updateExistingNotes = shouldUpdateExistingNotes(options, hasAuthoredNotes);
  const existingManifestPath = options.mergeExistingLatest
    ? await downloadExistingLatestJson({ tag, updateRepo: options.updateRepo, stageDir })
    : "";

  const manifestResult = await writeUpdaterManifest({
    rootDir,
    assetsDir,
    version: options.version,
    updateRepo: options.updateRepo,
    notesPath,
    existingManifestPath,
    preserveExistingNotes: !updateExistingNotes,
  });

  const assetNames = await fs.readdir(assetsDir);
  const supportedDownloadNames = new Set([
    `${APP_NAME}_${options.version}_macOS_apple_silicon.zip`,
    `${APP_NAME}_${options.version}_windows_x64.zip`,
  ]);
  const supportedUpdaterNames = new Set(["latest.json"]);
  for (const spec of UPDATER_PLATFORM_ASSETS) {
    const name = spec.fileName({ appName: APP_NAME, version: options.version });
    supportedUpdaterNames.add(name);
    supportedUpdaterNames.add(`${name}.sig`);
  }
  const downloadAssets = assetNames
    .filter((fileName) => supportedDownloadNames.has(fileName))
    .map((fileName) => path.join(assetsDir, fileName));
  const updaterAssets = assetNames
    .filter((fileName) => supportedUpdaterNames.has(fileName))
    .map((fileName) => path.join(assetsDir, fileName));

  if (downloadAssets.length === 0) {
    fail(`No downloadable zip assets found in ${assetsDir}`);
  }
  if (updaterAssets.length === 0) {
    fail(`No updater assets found in ${assetsDir}`);
  }

  const sharedRelease = options.releaseRepo.toLowerCase() === options.updateRepo.toLowerCase();
  const releaseAssets = updateExistingNotes ? [...downloadAssets, notesPath] : downloadAssets;
  createOrUpdateRelease({
    tag,
    repo: options.releaseRepo,
    title: `${APP_NAME} ${options.version}`,
    notesPath,
    assetPaths: sharedRelease ? [...releaseAssets, ...updaterAssets] : releaseAssets,
    options,
    updateExistingNotes,
  });
  if (!sharedRelease) {
    createOrUpdateRelease({
      tag,
      repo: options.updateRepo,
      title: `${APP_NAME} Updater ${options.version}`,
      notesPath,
      assetPaths: updaterAssets,
      options,
      updateExistingNotes,
    });
  }

  return manifestResult;
}

async function stageManifestOnly({ rootDir, assetsDir, notesPath, options }) {
  return writeUpdaterManifest({
    rootDir,
    assetsDir,
    version: options.version,
    updateRepo: options.updateRepo,
    notesPath,
  });
}

async function buildDesktopRelease(rootDir, options) {
  const { version, upload, draft, prerelease } = options;
  await syncReleaseVersions({ rootDir, version, checkOnly: true });
  const repo = DEFAULT_RELEASE_REPO;
  const tag = `v${version}`;
  const sourceSha = upload ? prepareDesktopPublication({ rootDir, repo, tag, draft, prerelease, run }) : null;
  const crossEnv = ensureWindowsCrossTools({ rootDir, run });
  ensureRustTargets(rootDir, [MAC_ARM64_TARGET, WINDOWS_X64_TARGET]);
  run("minisign", ["-v"], { stdio: "pipe" });

  const stageRoot = path.join(rootDir, "release-output", "local", "desktop");
  await fs.mkdir(stageRoot, { recursive: true });
  const stageDir = await fs.mkdtemp(path.join(stageRoot, `${tag}-`));
  const assetsDir = path.join(stageDir, "assets");
  const notesPath = path.join(assetsDir, RELEASE_NOTES_FILE_NAME);
  await fs.mkdir(assetsDir);

  console.log(`Building ${APP_NAME} ${version} for macOS Apple Silicon and Windows x64.`);
  await buildMacAssets({ rootDir, version, assetsDir, locked: true });
  await buildWindowsCrossAssets({ rootDir, version, assetsDir, run, crossEnv, signUpdaterArtifact });
  await writeReleaseNotes({ rootDir, version, outputPath: notesPath });
  const { discoveredPlatformIds } = await writeUpdaterManifest({ rootDir, assetsDir, version, updateRepo: repo, notesPath });
  if (discoveredPlatformIds.length !== UPDATER_PLATFORM_ASSETS.length) {
    fail("The combined updater manifest must contain both platforms.");
  }
  const assets = await verifyDesktopAssets({ rootDir, assetsDir, version, run });
  console.log(`Verified both platforms. Release assets: ${assetsDir}`);
  if (upload) await publishDesktopRelease({ rootDir, repo, tag, version, sourceSha, assets, notesPath, draft, prerelease, run });
  printLocalSummary({ stageDir, assetsDir, options, tag, uploaded: upload });
}

async function withReleaseBuildLock(rootDir, build) {
  const localReleaseDir = path.join(rootDir, "release-output", "local");
  const lockPath = path.join(localReleaseDir, ".build-lock");
  await fs.mkdir(localReleaseDir, { recursive: true });
  const lock = await fs.open(lockPath, "wx").catch(error => {
    if (error.code === "EEXIST") fail(`A release build already holds ${lockPath}.`);
    throw error;
  });
  try {
    await lock.writeFile(`${process.pid}\n`);
    await build();
  } finally {
    await lock.close();
    await fs.unlink(lockPath);
  }
}

function printLocalSummary({ stageDir, assetsDir, options, tag, uploaded }) {
  console.log("");
  console.log(`Local ${options.platform} release assets are ready.`);
  console.log(`- Stage dir: ${stageDir}`);
  console.log(`- Assets dir: ${assetsDir}`);
  console.log(`- Downloads: https://github.com/${options.releaseRepo}/releases/tag/${tag}`);
  console.log(`- Manifest:  https://github.com/${options.updateRepo}/releases/latest/download/latest.json`);

  if (!uploaded) {
    console.log("");
    console.log("Upload was skipped because --no-upload was provided.");
  }
}

async function buildSinglePlatformRelease(rootDir, options) {
  const stageDir = path.join(rootDir, "release-output", "local", `v${options.version}`);
  const assetsDir = path.join(stageDir, "assets");
  const notesPath = path.join(stageDir, RELEASE_NOTES_FILE_NAME);
  const tag = `v${options.version}`;

  console.log(`Preparing local ${options.platform} release for ${APP_NAME} ${options.version}...`);
  if (options.platform === "windows") {
    console.log(`- Windows build target: ${WINDOWS_X64_TARGET} (Windows 11 x64 compatible)`);
  }
  const versionResult = await syncReleaseVersions({ rootDir, version: options.version });
  console.log(`- macOS bundleVersion: ${versionResult.macBundleVersion}`);
  console.log(`- Windows wix version: ${versionResult.windowsWixVersion}`);

  await fs.rm(stageDir, { recursive: true, force: true });
  await fs.mkdir(assetsDir, { recursive: true });

  if (options.platform === "mac") {
    await buildMacAssets({ rootDir, version: options.version, assetsDir, skipBuild: options.skipBuild });
  } else {
    await buildWindowsAssets({ rootDir, version: options.version, assetsDir, skipBuild: options.skipBuild });
  }

  const { authored } = await writeReleaseNotes({ rootDir, version: options.version, outputPath: notesPath });

  if (options.upload) {
    await publishAssets({ rootDir, tag, stageDir, assetsDir, notesPath, options, hasAuthoredNotes: authored });
  } else {
    await stageManifestOnly({ rootDir, assetsDir, notesPath, options });
  }

  printLocalSummary({ stageDir, assetsDir, options, tag, uploaded: options.upload });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  await loadSigningEnvironment(options, rootDir);
  validateOptions(options);
  await ensureUpdaterPublicKeyMatches(options, rootDir);
  const build = options.platform === "desktop" ? buildDesktopRelease : buildSinglePlatformRelease;
  await withReleaseBuildLock(rootDir, () => build(rootDir, options));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  }
}
