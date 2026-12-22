import { accessSync, constants, statSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { APP_NAME, parseAppVersion, toWindowsWixVersion } from "./release_tools.mjs";

const WINDOWS_TARGET = "x86_64-pc-windows-msvc";
const WINDOWS_PLATFORM = "win32-x64";
const APP_EXE = `${APP_NAME}.exe`;
const ADAPTERS = ["browser_evaluate.mjs", "computer_use.mjs", "feishu_adapter_sidecar.mjs"];
const AMD64 = 0x8664;
const I386 = 0x014c;

function findCommand(name, searchPath) {
  return searchPath.split(path.delimiter).filter(Boolean).some((directory) => {
    const file = path.join(directory, name);
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

export function ensureWindowsCrossTools({ rootDir, run }) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Cross-building Windows release assets requires Apple Silicon and arm64 Node.js.");
  }

  const cargoBin = path.join(process.env.CARGO_HOME || path.join(os.homedir(), ".cargo"), "bin");
  const searchPath = [process.env.PATH, cargoBin, "/opt/homebrew/bin"].filter(Boolean).join(path.delimiter);
  const env = { ...process.env, PATH: searchPath, XWIN_ARCH: process.env.XWIN_ARCH || "x86_64" };
  if (findCommand("brew", searchPath)) {
    const prefixes = ["llvm", "lld", "makensis", "sevenzip"].map((formula) => (
      run("brew", ["--prefix", formula], { cwd: rootDir, env, stdio: "pipe", allowFailure: true }).stdout.trim()
    ));
    env.PATH = [searchPath, ...prefixes.filter(Boolean).map((prefix) => path.join(prefix, "bin"))].join(path.delimiter);
  }

  const requiredTools = ["cargo-xwin", "rustup", "clang-cl", "llvm-rc", "lld-link", "makensis", "7zz"];
  const missing = requiredTools.filter((name) => !findCommand(name, env.PATH));
  if (missing.length) {
    throw new Error([
      `Missing Windows cross-build tools: ${missing.join(", ")}.`,
      "Install tools with `brew install llvm lld makensis sevenzip` and `cargo install --locked cargo-xwin`.",
      "Install the Windows Rust target using `rustup target add x86_64-pc-windows-msvc`.",
    ].join("\n"));
  }

  const targets = run("rustup", ["target", "list", "--installed"], { cwd: rootDir, env, stdio: "pipe" }).stdout.split(/\s+/);
  if (!targets.includes(WINDOWS_TARGET)) {
    throw new Error(`Missing Windows Rust target. Run \`rustup target add ${WINDOWS_TARGET}\`.`);
  }
  return env;
}

function peIdentity(bytes, file) {
  const invalid = () => new Error(`Invalid PE executable or version resource: ${file}`);
  if (bytes.length < 64 || bytes.toString("ascii", 0, 2) !== "MZ") throw invalid();
  const header = bytes.readUInt32LE(0x3c);
  const optionalHeader = header + 24;
  if (optionalHeader > bytes.length || bytes.readUInt32LE(header) !== 0x4550) throw invalid();

  const machine = bytes.readUInt16LE(header + 4);
  const sectionCount = bytes.readUInt16LE(header + 6);
  const optionalHeaderSize = bytes.readUInt16LE(header + 20);
  const sectionStart = optionalHeader + optionalHeaderSize;
  if (optionalHeaderSize < 70 || sectionStart + sectionCount * 40 > bytes.length) throw invalid();
  const subsystem = bytes.readUInt16LE(optionalHeader + 68);
  const productVersion = Buffer.from("ProductVersion\0", "utf16le");

  for (let index = 0; index < sectionCount; index += 1) {
    const section = sectionStart + index * 40;
    if (bytes.toString("ascii", section, section + 8).replace(/\0+$/, "") !== ".rsrc") continue;
    const resourceStart = bytes.readUInt32LE(section + 20);
    const resourceEnd = resourceStart + bytes.readUInt32LE(section + 16);
    if (resourceEnd > bytes.length) throw invalid();
    const resource = bytes.subarray(resourceStart, resourceEnd);
    const key = resource.indexOf(productVersion);
    if (key < 6 || resource.readUInt16LE(key - 2) !== 1) throw invalid();
    const versionStart = Math.ceil((key + productVersion.length) / 4) * 4;
    const versionEnd = versionStart + resource.readUInt16LE(key - 4) * 2;
    if (versionEnd <= versionStart || versionEnd > resource.length) throw invalid();
    return { machine, subsystem, version: resource.toString("utf16le", versionStart, versionEnd).replace(/\0+$/, "") };
  }
  throw invalid();
}

function verifyWindowsExe(bytes, file, version, machines) {
  const identity = peIdentity(bytes, file);
  if (!machines.includes(identity.machine) || identity.subsystem !== 2) {
    throw new Error(`Unexpected Windows executable architecture or subsystem: ${file}`);
  }
  if (![version, toWindowsWixVersion(version)].includes(identity.version)) {
    throw new Error(`Windows executable version mismatch in ${file}. Expected ${version}, found ${identity.version}.`);
  }
}

async function verifyBrowserRuntime(directory) {
  const runtime = path.join(directory, "browser-runtime", "runtime");
  const manifest = JSON.parse(await fs.readFile(path.join(runtime, "manifest.json"), "utf8"));
  await fs.access(path.join(runtime, "playwright-core", "index.mjs"), constants.R_OK);
  if (manifest.mode === "bundled" && manifest.platforms?.includes(WINDOWS_PLATFORM)) {
    await fs.access(path.join(runtime, WINDOWS_PLATFORM, "node.exe"), constants.R_OK);
    await fs.access(path.join(runtime, WINDOWS_PLATFORM, "chromium", "chrome-headless-shell.exe"), constants.R_OK);
  } else if (manifest.mode !== "on_demand") {
    throw new Error("The Windows package does not contain a supported browser runtime.");
  }
}

export async function buildWindowsCrossAssets({ rootDir, version, assetsDir, run, signUpdaterArtifact, crossEnv }) {
  version = parseAppVersion(version).raw;
  const targetDir = path.join(rootDir, "src-tauri", "target");
  const env = { ...(crossEnv || ensureWindowsCrossTools({ rootDir, run })), CARGO_TARGET_DIR: targetDir };
  const releaseDir = path.join(targetDir, WINDOWS_TARGET, "release");
  const executablePath = path.join(releaseDir, APP_EXE);
  const installerPath = path.join(releaseDir, "bundle", "nsis", `${APP_NAME}_${version}_x64-setup.exe`);
  // The host CLI does not accept NSIS in --bundles. Override the target configuration.
  const config = JSON.stringify({ bundle: { targets: ["nsis"] } });
  await Promise.all([installerPath, `${installerPath}.sig`].map((file) => fs.rm(file, { force: true })));
  run("npm", ["run", "tauri", "build", "--", "--ci", "--runner", "cargo-xwin", "--target", WINDOWS_TARGET, "--config", config, "--", "--locked"], { cwd: rootDir, env });

  const executable = await fs.readFile(executablePath);
  verifyWindowsExe(executable, executablePath, version, [AMD64]);
  verifyWindowsExe(await fs.readFile(installerPath), installerPath, version, [I386, AMD64]);

  const stage = await fs.mkdtemp(path.join(assetsDir, ".windows-cross-"));
  try {
    const unpacked = path.join(stage, "nsis");
    run("7zz", ["x", "-bso0", "-y", `-o${unpacked}`, installerPath], { cwd: rootDir, env });
    const packagedNames = (await fs.readdir(unpacked)).filter((name) => name.toLowerCase() === APP_EXE.toLowerCase());
    const packagedBinaries = await Promise.all(packagedNames.map((name) => fs.readFile(path.join(unpacked, name))));
    if (!packagedBinaries.length || !packagedBinaries.every((binary) => binary.equals(executable))) {
      throw new Error("The NSIS installer does not contain the compiled Windows application.");
    }
    await verifyBrowserRuntime(unpacked);

    const portable = path.join(stage, "portable");
    const portableExe = `${APP_NAME}-${version}-windows-portable.exe`;
    await fs.mkdir(path.join(portable, "scripts"), { recursive: true });
    await fs.copyFile(executablePath, path.join(portable, portableExe));
    for (const name of ADAPTERS) {
      await fs.copyFile(path.join(unpacked, "scripts", name), path.join(portable, "scripts", name));
    }
    await fs.cp(path.join(unpacked, "browser-runtime"), path.join(portable, "browser-runtime"), {
      recursive: true,
      filter: (source) => path.basename(source) !== ".DS_Store" && !path.basename(source).startsWith("._"),
    });

    const zipName = `${APP_NAME}_${version}_windows_x64.zip`;
    const zipPath = path.join(stage, zipName);
    run("/usr/bin/zip", ["-q", "-X", "-r", zipPath, portableExe, "scripts", "browser-runtime"], { cwd: portable });
    run("/usr/bin/unzip", ["-tq", zipPath], { cwd: rootDir });

    const updaterName = `${APP_NAME}_${version}_updater_windows_x86_64.exe`;
    const updaterPath = path.join(stage, updaterName);
    await fs.copyFile(installerPath, updaterPath);
    await signUpdaterArtifact(rootDir, updaterPath);
    const signature = await fs.readFile(`${updaterPath}.sig`, "utf8");
    if (!signature.trim()) throw new Error("The Windows updater signature is empty.");

    for (const name of [zipName, updaterName, `${updaterName}.sig`]) {
      await fs.rename(path.join(stage, name), path.join(assetsDir, name));
    }
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}
