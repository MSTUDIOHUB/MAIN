import { lstatSync } from "node:fs";
import { copyFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

// Build the remote entry with the same plugins as the hosted PWA. Never use
// its relay staging area, the desktop dist, or local VITE_* settings.
const root = fileURLToPath(new URL("../remote-web/", import.meta.url));
const outDir = path.join(root, "dist");
if (lstatSync(outDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
  throw new Error("Refusing to clear a linked LAN output directory");
}
process.env.NODE_ENV = "production";
const result = await build({
  root,
  mode: "lan",
  configFile: path.join(root, "vite.config.ts"),
  envFile: false,
  envPrefix: [],
  build: { outDir, emptyOutDir: true, copyPublicDir: false, sourcemap: false },
});

// Never recursively copy public/ or enumerate a directory for inclusion.
// Include every emitted chunk (even lazy imports) and just these PWA files.
const files = result.output.map(entry => entry.fileName);
for (const name of ["icon-192.png", "icon-512.png", "manifest.webmanifest"]) {
  const source = path.join(root, "public", name);
  if (!lstatSync(source).isFile()) throw new Error(`Invalid mobile asset: ${name}`);
  await copyFile(source, path.join(outDir, name));
  files.push(name);
}
await writeFile(path.join(outDir, ".lan-files"), files.sort().join("\n") + "\n");
