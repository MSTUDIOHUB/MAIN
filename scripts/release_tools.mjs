import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const APP_NAME = "MAIN";
const PROJECT_ROOT = fileURLToPath(new URL("../", import.meta.url));

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseAppVersion(version) {
  const normalized = String(version || "").trim();
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(normalized);

  if (!match) {
    throw new Error(`Unsupported app version: ${version}`);
  }

  const prerelease = match[4] || "";
  const prereleaseNumberMatch = prerelease.match(/(?:^|[.-])(\d+)(?:$|[.-])/);

  return {
    raw: normalized,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    prereleaseNumber: prereleaseNumberMatch ? Number(prereleaseNumberMatch[1]) : prerelease ? 1 : 0,
  };
}

export async function readArchivedReleaseNotes({ rootDir, version }) {
  const validatedVersion = parseAppVersion(version).raw;
  const notesPath = path.join(rootDir, "docs", "releases", `Release_Notes_${validatedVersion}_ZH.md`);
  let notes;
  try {
    notes = await fs.readFile(notesPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!notes.trim()) throw new Error(`Empty authored release notes: ${notesPath}`);
  return notes;
}

export function toMacBundleVersion(version) {
  const { major, minor, patch } = parseAppVersion(version);
  return `${major}.${minor}.${patch}`;
}

export function toWindowsWixVersion(version) {
  const { major, minor, patch, prerelease, prereleaseNumber } = parseAppVersion(version);
  return `${major}.${minor}.${patch}.${prerelease ? prereleaseNumber : 0}`;
}

async function readJson(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  return JSON.parse(raw);
}

async function writeJson(filePath, value) {
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function cargoVersionChanges(filePath, version) {
  const raw = await fs.readFile(filePath, "utf8");
  const lines = raw.split("\n");
  let inPackageSection = false;
  let updated = false;
  let packageName;

  const nextLines = lines.map((line) => {
    if (/^\s*\[package\]\s*$/.test(line)) {
      inPackageSection = true;
      return line;
    }

    if (/^\s*\[.+\]\s*$/.test(line)) {
      inPackageSection = false;
      return line;
    }

    if (inPackageSection) packageName ||= /^name\s*=\s*"([^"]+)"\s*$/.exec(line)?.[1];
    if (inPackageSection && /^version\s*=\s*".*"\s*$/.test(line) && !updated) {
      updated = true;
      return line.replace(/"[^"]*"/, `"${version}"`);
    }

    return line;
  });

  if (!updated) {
    throw new Error(`Could not update package version in ${filePath}`);
  }

  const contents = nextLines.join("\n");
  const changes = contents !== raw ? [[filePath, contents]] : [];
  const lockPath = path.join(path.dirname(filePath), "Cargo.lock");
  if (!(await pathExists(lockPath))) return changes;
  if (!packageName) throw new Error(`Could not find the root package name in ${filePath}`);

  const lock = await fs.readFile(lockPath, "utf8");
  const rootPackage = new RegExp(`^(\\[\\[package\\]\\]\\r?\\nname = "${escapeRegex(packageName)}"\\r?\\nversion = )"[^"\\r\\n]+"(?!\\r?\\nsource = )`, "gm");
  if ([...lock.matchAll(rootPackage)].length !== 1) {
    throw new Error(`Could not find a unique ${packageName} entry in ${lockPath}`);
  }
  const updatedLock = lock.replace(rootPackage, (_, prefix) => `${prefix}"${version}"`);
  if (updatedLock !== lock) changes.push([lockPath, updatedLock]);
  return changes;
}

export async function syncReleaseVersions({ rootDir, version, checkOnly = false }) {
  version = parseAppVersion(version).raw;
  const packageJsonPath = path.join(rootDir, "package.json");
  const packageLockPath = path.join(rootDir, "package-lock.json");
  const tauriConfigPath = path.join(rootDir, "src-tauri", "tauri.conf.json");
  const tauriMacConfigPath = path.join(rootDir, "src-tauri", "tauri.macos.conf.json");
  const tauriWindowsConfigPath = path.join(rootDir, "src-tauri", "tauri.windows.conf.json");
  const cargoTomlPath = path.join(rootDir, "src-tauri", "Cargo.toml");

  const packageJson = await readJson(packageJsonPath);
  const packageLock = await readJson(packageLockPath);
  const tauriConfig = await readJson(tauriConfigPath);
  const tauriMacConfig = await readJson(tauriMacConfigPath);
  const tauriWindowsConfig = await readJson(tauriWindowsConfigPath);
  const configs = new Map([
    [packageJsonPath, packageJson],
    [packageLockPath, packageLock],
    [tauriConfigPath, tauriConfig],
    [tauriMacConfigPath, tauriMacConfig],
    [tauriWindowsConfigPath, tauriWindowsConfig],
  ]);
  const originals = new Map([...configs].map(([file, value]) => [file, JSON.stringify(value)]));

  packageJson.version = version;
  packageLock.version = version;
  if (packageLock.packages?.[""]) {
    packageLock.packages[""].version = version;
  }
  tauriConfig.version = version;
  tauriMacConfig.bundle = tauriMacConfig.bundle || {};
  tauriMacConfig.bundle.macOS = tauriMacConfig.bundle.macOS || {};
  tauriMacConfig.bundle.macOS.bundleVersion = toMacBundleVersion(version);
  tauriWindowsConfig.bundle = tauriWindowsConfig.bundle || {};
  tauriWindowsConfig.bundle.windows = tauriWindowsConfig.bundle.windows || {};
  tauriWindowsConfig.bundle.windows.wix = tauriWindowsConfig.bundle.windows.wix || {};
  tauriWindowsConfig.bundle.windows.wix.version = toWindowsWixVersion(version);

  const changedConfigs = [...configs].filter(([file, value]) => JSON.stringify(value) !== originals.get(file));
  const changedCargoFiles = await cargoVersionChanges(cargoTomlPath, version);
  if (checkOnly) {
    const mismatches = [...changedConfigs, ...changedCargoFiles].map(([file]) => path.relative(rootDir, file));
    if (mismatches.length) {
      throw new Error(`Version ${version} does not match ${mismatches.join(", ")}. Run npm run release:bump -- ${version} first.`);
    }
  } else {
    await Promise.all([
      ...changedConfigs.map(([file, value]) => writeJson(file, value)),
      ...changedCargoFiles.map(([file, contents]) => fs.writeFile(file, contents, "utf8")),
    ]);
  }

  return {
    version,
    macBundleVersion: tauriMacConfig.bundle.macOS.bundleVersion,
    windowsWixVersion: tauriWindowsConfig.bundle.windows.wix.version,
  };
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function findMatchesInDirectory(directoryPath, regex) {
  if (!(await pathExists(directoryPath))) {
    return [];
  }

  const entries = await fs.readdir(directoryPath, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && regex.test(entry.name))
    .map((entry) => path.join(directoryPath, entry.name))
    .sort((left, right) => left.localeCompare(right));
}

export async function collectPublicReleaseArtifacts({ rootDir, version, appName = APP_NAME }) {
  const escapedVersion = escapeRegex(version);
  const macTargets = ["aarch64-apple-darwin/release"];
  const windowsTargets = ["release", "x86_64-pc-windows-msvc/release"];

  const specs = [
    {
      id: "mac-share-zip",
      label: "macOS Apple Silicon unsigned share ZIP",
      targets: macTargets,
      relativeExactPath: path.join("bundle", "macos", `${appName}-${version}-macOS-apple-silicon-unsigned-share.zip`),
    },
    {
      id: "mac-dmg",
      label: "macOS Apple Silicon DMG",
      targets: macTargets,
      relativeDirectoryPath: path.join("bundle", "dmg"),
      regex: new RegExp(`^${escapeRegex(appName)}_${escapedVersion}_(?:aarch64|arm64)\\.dmg$`, "i"),
    },
    {
      id: "windows-portable",
      label: "Windows portable ZIP",
      targets: windowsTargets,
      relativeExactPath: path.join("portable", `${appName}_${version}_windows_x64.zip`),
    },
    {
      id: "windows-nsis",
      label: "Windows NSIS installer",
      targets: windowsTargets,
      relativeDirectoryPath: path.join("bundle", "nsis"),
      regex: new RegExp(`^${escapeRegex(appName)}_${escapedVersion}_.+\\.exe$`, "i"),
    },
    {
      id: "windows-msi",
      label: "Windows MSI installer",
      targets: windowsTargets,
      relativeDirectoryPath: path.join("bundle", "msi"),
      regex: new RegExp(`^${escapeRegex(appName)}_${escapedVersion}_.+\\.msi$`, "i"),
    },
  ];

  const artifacts = [];

  for (const spec of specs) {
    if (spec.relativeExactPath) {
      const candidates = [];
      for (const target of spec.targets) {
        const fullPath = path.join(rootDir, "src-tauri", "target", target, spec.relativeExactPath);
        if (await pathExists(fullPath)) {
          const stat = await fs.stat(fullPath);
          candidates.push({ fullPath, mtimeMs: stat.mtimeMs });
        }
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
        artifacts.push({
          id: spec.id,
          label: spec.label,
          sourcePath: candidates[0].fullPath,
          fileName: path.basename(candidates[0].fullPath),
        });
      }
      continue;
    }

    if (spec.relativeDirectoryPath && spec.regex) {
      const basenameToArtifact = new Map();
      for (const target of spec.targets) {
        const dirPath = path.join(rootDir, "src-tauri", "target", target, spec.relativeDirectoryPath);
        if (!(await pathExists(dirPath))) {
          continue;
        }
        const matches = await findMatchesInDirectory(dirPath, spec.regex);
        for (const matchPath of matches) {
          const fileName = path.basename(matchPath);
          const stat = await fs.stat(matchPath);
          const existing = basenameToArtifact.get(fileName);
          if (!existing || stat.mtimeMs > existing.mtimeMs) {
            basenameToArtifact.set(fileName, {
              id: spec.id,
              label: spec.label,
              sourcePath: matchPath,
              fileName,
              mtimeMs: stat.mtimeMs,
            });
          }
        }
      }
      for (const artifact of basenameToArtifact.values()) {
        artifacts.push({
          id: artifact.id,
          label: artifact.label,
          sourcePath: artifact.sourcePath,
          fileName: artifact.fileName,
        });
      }
    }
  }

  return artifacts;
}

function buildReleaseNotes({ version, channel, publicRepo, repositoryUrl, latestUrl, tagUrl, assets }) {
  const assetLines = assets
    .map((asset) => `- ${asset.fileName} (${asset.label}, ${(asset.size / (1024 * 1024)).toFixed(2)} MB)`)
    .join("\n");

  return [
    `# MAIN ${version}`,
    "",
    `- Release channel: ${channel}`,
    `- Public repo: ${publicRepo}`,
    `- Latest download page: ${latestUrl}`,
    `- Versioned release page: ${tagUrl}`,
    "",
    "## Assets",
    assetLines,
    "",
    "## What's New",
    "- TODO: summarize the main changes for this release.",
    "",
    "## Rollout",
    "- Upload the generated assets to the public GitHub Release.",
    "- Keep the homepage download button pointing at the stable latest URL.",
    "- Source code and contribution instructions are available at https://github.com/MSTUDIOHUB/MAIN.",
    "",
    "## Suggested gh CLI",
    "```bash",
    `gh release create v${version} release-output/public/v${version}/assets/* --repo ${publicRepo} --title \"MAIN ${version}\" --notes-file release-output/public/v${version}/release-notes.md`,
    "```",
    "",
    `Repository: ${repositoryUrl}`,
  ].join("\n");
}

export async function preparePublicRelease({
  rootDir,
  version,
  publicRepo,
  outputDir = path.join(rootDir, "release-output", "public"),
  channel = "beta",
}) {
  version = parseAppVersion(version).raw;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(publicRepo || "")) {
    throw new Error(`Invalid public repo: ${publicRepo}`);
  }

  const archivedNotes = await readArchivedReleaseNotes({ rootDir, version });

  const artifacts = await collectPublicReleaseArtifacts({ rootDir, version });
  if (artifacts.length === 0) {
    throw new Error(`No release artifacts found for version ${version}`);
  }

  const stageDir = path.join(outputDir, `v${version}`);
  const assetsDir = path.join(stageDir, "assets");
  const repositoryUrl = `https://github.com/${publicRepo}`;
  const latestUrl = `${repositoryUrl}/releases/latest`;
  const tagUrl = `${repositoryUrl}/releases/tag/v${version}`;

  await fs.rm(stageDir, { recursive: true, force: true });
  await fs.mkdir(assetsDir, { recursive: true });

  const copiedAssets = [];

  for (const artifact of artifacts) {
    const destinationPath = path.join(assetsDir, artifact.fileName);
    await fs.copyFile(artifact.sourcePath, destinationPath);
    const stats = await fs.stat(destinationPath);

    copiedAssets.push({
      ...artifact,
      destinationPath,
      relativePath: path.relative(stageDir, destinationPath),
      size: stats.size,
    });
  }

  const metadata = {
    appName: APP_NAME,
    version,
    channel,
    publicRepo,
    repositoryUrl,
    latestUrl,
    tagUrl,
    generatedAt: new Date().toISOString(),
    assets: copiedAssets.map((asset) => ({
      id: asset.id,
      label: asset.label,
      fileName: asset.fileName,
      relativePath: asset.relativePath,
      size: asset.size,
    })),
  };

  const metadataPath = path.join(stageDir, "release-metadata.json");
  await fs.writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");

  const websiteLinksPath = path.join(stageDir, "website-links.json");
  await fs.writeFile(
    websiteLinksPath,
    `${JSON.stringify({ publicRepo, repositoryUrl, latestUrl, tagUrl }, null, 2)}\n`,
    "utf8",
  );

  const notesPath = path.join(stageDir, "release-notes.md");
  await fs.writeFile(
    notesPath,
    archivedNotes ?? `${buildReleaseNotes({
      version,
      channel,
      publicRepo,
      repositoryUrl,
      latestUrl,
      tagUrl,
      assets: copiedAssets,
    })}\n`,
    "utf8",
  );

  return {
    version,
    publicRepo,
    stageDir,
    assetsDir,
    latestUrl,
    tagUrl,
    repositoryUrl,
    assets: copiedAssets,
    metadataPath,
    notesPath,
    websiteLinksPath,
  };
}

export const UPDATER_PLATFORM_ASSETS = [
  {
    id: "darwin-aarch64",
    fileName: ({ appName, version }) => `${appName}_${version}_updater_darwin_aarch64.app.tar.gz`,
    aliases: ["darwin-aarch64", "darwin-aarch64-app"],
  },
  {
    id: "windows-x86_64",
    fileName: ({ appName, version }) => `${appName}_${version}_updater_windows_x86_64.exe`,
    aliases: ["windows-x86_64", "windows-x86_64-nsis"],
  },
];

function assetDownloadUrl({ updateRepo, version, fileName }) {
  return `https://github.com/${updateRepo}/releases/download/v${version}/${encodeURIComponent(fileName)}`;
}

async function readExistingManifest(existingManifestPath, version) {
  if (!existingManifestPath || !(await pathExists(existingManifestPath))) {
    return null;
  }

  const manifest = JSON.parse(await fs.readFile(existingManifestPath, "utf8"));
  if (manifest.version !== version || !manifest.platforms || typeof manifest.platforms !== "object") {
    return null;
  }

  return manifest;
}

export async function buildUpdaterManifest({
  assetsDir,
  version,
  updateRepo,
  notes,
  appName = APP_NAME,
  existingManifestPath = "",
  preserveExistingNotes = false,
  generatedAt = new Date(),
}) {
  version = parseAppVersion(version).raw;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(updateRepo || "")) {
    throw new Error(`Invalid updater repo: ${updateRepo}`);
  }

  const existingManifest = await readExistingManifest(existingManifestPath, version);
  const manifestNotes = preserveExistingNotes && existingManifest?.notes ? existingManifest.notes : notes;
  const platforms = {};
  const discoveredPlatformIds = [];

  for (const spec of UPDATER_PLATFORM_ASSETS) {
    const fileName = spec.fileName({ appName, version });
    const assetPath = path.join(assetsDir, fileName);

    if (!(await pathExists(assetPath))) {
      for (const alias of spec.aliases) {
        const entry = existingManifest?.platforms[alias];
        if (typeof entry?.url === "string" && URL.canParse(entry.url) &&
            new URL(entry.url).pathname.endsWith(`/${encodeURIComponent(fileName)}`)) {
          platforms[alias] = entry;
        }
      }
      continue;
    }

    const signaturePath = `${assetPath}.sig`;
    if (!(await pathExists(signaturePath))) {
      throw new Error(`Missing updater signature: ${signaturePath}`);
    }

    const entry = {
      signature: (await fs.readFile(signaturePath, "utf8")).trim(),
      url: assetDownloadUrl({ updateRepo, version, fileName }),
    };

    spec.aliases.forEach((alias) => {
      platforms[alias] = entry;
    });
    discoveredPlatformIds.push(spec.id);
  }

  if (Object.keys(platforms).length === 0) {
    throw new Error(`No updater assets found for version ${version}`);
  }

  return {
    manifest: {
      version,
      notes: manifestNotes,
      pub_date: generatedAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
      platforms,
    },
    discoveredPlatformIds,
  };
}

export async function writeUpdaterManifest({
  rootDir = PROJECT_ROOT,
  assetsDir,
  version,
  updateRepo,
  notesPath,
  outputPath = path.join(assetsDir, "latest.json"),
  appName = APP_NAME,
  existingManifestPath = "",
  preserveExistingNotes = false,
  generatedAt,
}) {
  version = parseAppVersion(version).raw;
  const archivedNotes = await readArchivedReleaseNotes({ rootDir, version });
  const notes = archivedNotes ?? await fs.readFile(notesPath, "utf8");
  const result = await buildUpdaterManifest({
    assetsDir,
    version,
    updateRepo,
    notes,
    appName,
    existingManifestPath,
    preserveExistingNotes: archivedNotes === null && preserveExistingNotes,
    generatedAt,
  });

  if (archivedNotes !== null) await fs.writeFile(notesPath, notes, "utf8");
  await fs.writeFile(outputPath, `${JSON.stringify(result.manifest, null, 2)}\n`, "utf8");

  return {
    ...result,
    outputPath,
  };
}
