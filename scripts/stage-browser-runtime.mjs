import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signBrowserRuntimeMac } from "./sign-browser-runtime-mac.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const nodeVersion = "24.22.3";
const playwrightCore = path.join(root, "node_modules", "playwright-core");
const assets = {
  "darwin-arm64": {
    download: `node-v${nodeVersion}-darwin-arm64.tar.gz`,
    sha256: "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd",
    browserPlatform: "mac12-arm64",
    browserDirectory: "chrome-headless-shell-mac-arm64",
  },
  "win32-x64": {
    download: "win-x64/node.exe",
    sha256: "86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6",
    browserPlatform: "win64",
    browserDirectory: "chrome-headless-shell-win64",
  },
};

function platformsFor(target) {
  if (target === "aarch64-apple-darwin") return ["darwin-arm64"];
  if (target.endsWith("-apple-darwin") || (!target && process.platform === "darwin" && process.arch !== "arm64")) {
    throw new Error("MAIN supports macOS on Apple Silicon only.");
  }
  if (/^x86_64-.*windows-/.test(target)) return ["win32-x64"];
  if (!target) {
    const host = `${process.platform}-${process.arch}`;
    return assets[host] ? [host] : [];
  }
  if (!target.includes("apple-darwin") && !target.includes("windows")) return [];
  throw new Error(`Unsupported packaged browser target: ${target}`);
}

const fileExists = async (file) => (await stat(file).catch(() => null))?.isFile() === true;

function run(program, args, options = {}) {
  const result = spawnSync(program, args, { stdio: "inherit", ...options });
  if (result.status !== 0) throw result.error || new Error(`${program} failed with exit code ${result.status}`);
}

function download(url, output) {
  run(process.platform === "win32" ? "curl.exe" : "curl", [
    "--fail", "--silent", "--show-error", "--location", "--retry", "2",
    "--connect-timeout", "15", "--max-time", "180", "--output", output, url,
  ]);
}

async function downloadNode(info, cacheDir, destination) {
  const fileName = path.basename(info.download);
  const cached = path.join(cacheDir, fileName);
  const valid = (bytes) => createHash("sha256").update(bytes).digest("hex") === info.sha256;
  let bytes = await readFile(cached).catch(() => undefined);
  if (!bytes || !valid(bytes)) {
    const partial = `${cached}.${process.pid}.part`;
    try {
      download(`https://nodejs.org/dist/v${nodeVersion}/${info.download}`, partial);
      bytes = await readFile(partial);
      if (!valid(bytes)) throw new Error(`Node.js SHA-256 mismatch for ${info.download}`);
      await rename(partial, cached);
    } finally {
      await rm(partial, { force: true });
    }
  }
  if (info.download.endsWith(".exe")) {
    await writeFile(destination, bytes);
    return;
  }
  const directory = fileName.replace(/\.tar\.gz$/, "");
  const unpack = await mkdtemp(path.join(tmpdir(), "main-browser-node-"));
  try {
    run("tar", ["-xzf", cached, "-C", unpack, `${directory}/bin/node`, `${directory}/LICENSE`]);
    await cp(path.join(unpack, directory, "bin", "node"), destination);
    await cp(path.join(unpack, directory, "LICENSE"), path.join(path.dirname(destination), "NODE-LICENSE"));
    await chmod(destination, 0o755);
  } finally {
    await rm(unpack, { recursive: true, force: true });
  }
}

function defaultBrowserCache() {
  switch (process.platform) {
    case "darwin": return path.join(homedir(), "Library", "Caches", "ms-playwright");
    case "win32": return path.join(process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local"), "ms-playwright");
    default: return path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "ms-playwright");
  }
}

async function stagePlatform(platform, info, revision, cacheDir, destination) {
  const platformDir = path.join(destination, platform);
  const platformCache = path.join(cacheDir, platform);
  await Promise.all([mkdir(platformDir, { recursive: true }), mkdir(platformCache, { recursive: true })]);
  const windows = platform.startsWith("win32");
  const nodeName = windows ? "node.exe" : "node";
  const shellName = windows ? "chrome-headless-shell.exe" : "chrome-headless-shell";
  const installed = `chromium_headless_shell-${revision}`;
  const requestedCache = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const hostCache = requestedCache === "0"
    ? path.join(playwrightCore, ".local-browsers")
    : requestedCache ? path.resolve(requestedCache) : defaultBrowserCache();
  const browserIn = (cache) => path.join(cache, installed, info.browserDirectory);
  let browser = browserIn(hostCache);
  if (!(await fileExists(path.join(browser, shellName)))) {
    browser = browserIn(platformCache);
    if (!(await fileExists(path.join(browser, shellName)))) {
      run(process.execPath, [path.join(playwrightCore, "cli.js"), "install", "--only-shell", "chromium"], {
        cwd: root,
        env: {
          ...process.env,
          PLAYWRIGHT_BROWSERS_PATH: platformCache,
          PLAYWRIGHT_HOST_PLATFORM_OVERRIDE: info.browserPlatform,
          PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT: process.env.PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT || "120000",
        },
      });
    }
  }
  if (!(await fileExists(path.join(browser, shellName)))) throw new Error(`Missing Chromium headless executable for ${platform}`);
  await Promise.all([
    downloadNode(info, platformCache, path.join(platformDir, nodeName)),
    cp(browser, path.join(platformDir, "chromium"), { recursive: true }),
  ]);
  if (windows) {
    const license = path.join(platformCache, "NODE-LICENSE");
    if (!(await fileExists(license))) {
      // The official standalone Windows download does not contain the license.
      download(`https://raw.githubusercontent.com/nodejs/node/v${nodeVersion}/LICENSE`, license);
    }
    await cp(license, path.join(platformDir, "NODE-LICENSE"));
  }
}

const target = process.argv[2] || process.env.TAURI_ENV_TARGET_TRIPLE || "";
const output = process.argv[3] ? path.resolve(process.argv[3]) : path.join(root, "src-tauri", "browser-runtime", "runtime");
const platforms = platformsFor(target);
const bundleBinaries = process.env.MAIN_BUNDLE_BROWSER_RUNTIME === "1";
if (platforms.length > 0 || !bundleBinaries) {
  const corePackage = JSON.parse(await readFile(path.join(playwrightCore, "package.json"), "utf8"));
  const browserRegistry = JSON.parse(await readFile(path.join(playwrightCore, "browsers.json"), "utf8"));
  const revision = browserRegistry.browsers.find((browser) => browser.name === "chromium-headless-shell")?.revision;
  if (!revision) throw new Error("Playwright has no pinned Chromium headless shell");
  const cacheDir = path.join(root, "src-tauri", "target", "browser-runtime-cache");
  await mkdir(path.dirname(output), { recursive: true });
  const stage = await mkdtemp(path.join(path.dirname(path.dirname(output)), ".main-browser-runtime-stage-"));
  try {
    await cp(playwrightCore, path.join(stage, "playwright-core"), {
      recursive: true,
      filter: (entry) => !path.relative(playwrightCore, entry).split(path.sep).includes(".local-browsers"),
    });
    if (bundleBinaries) {
      for (const platform of platforms) await stagePlatform(platform, assets[platform], revision, cacheDir, stage);
      await signBrowserRuntimeMac(stage, platforms);
    }
    await writeFile(
      path.join(stage, "manifest.json"),
      JSON.stringify({
        mode: bundleBinaries ? "bundled" : "on_demand",
        nodeVersion,
        playwrightVersion: corePackage.version,
        revision,
        platforms: bundleBinaries ? platforms : [],
      }),
    );
    if (await stat(output).catch(() => null)) {
      const previous = await readFile(path.join(output, "manifest.json"), "utf8").catch(() => "");
      if (!previous.includes('"playwrightVersion"') || !previous.includes('"nodeVersion"')) {
        throw new Error(`Refusing to replace a non-runtime directory: ${output}`);
      }
    }
    if (process.platform !== "win32") await chmod(stage, 0o755);
    await rm(output, { recursive: true, force: true });
    await rename(stage, output);
    console.log(
      bundleBinaries
        ? `Staged bundled headless browser runtime for ${platforms.join(", ")}`
        : `Staged lightweight on-demand browser runtime (playwright-core ${corePackage.version}, revision ${revision})`,
    );
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
