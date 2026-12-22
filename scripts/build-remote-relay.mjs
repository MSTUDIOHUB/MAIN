import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

// The desktop ships a closed set of release bytes. Do not read a checkout,
// user-provided files, .env values or Wrangler staging output at deploy time.
const mobile = fileURLToPath(new URL("../remote-web/", import.meta.url));
const relay = fileURLToPath(new URL("../cloud-gateway/remote-relay/", import.meta.url));
const output = path.join(relay, "dist", "embedded.json");
for (const file of [path.dirname(output), output]) {
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Refusing to write a linked relay bundle");
  }
}
process.env.NODE_ENV = "production";
const settings = { envFile: false, envPrefix: [], mode: "production" };
const options = { write: false, copyPublicDir: false, sourcemap: false };
const web = await build({
  ...settings, root: mobile, configFile: path.join(mobile, "vite.config.ts"),
  build: options,
});
const [api] = await build({
  ...settings, root: relay, configFile: false, publicDir: false,
  build: {
    ...options, target: "es2022", minify: true,
    lib: { entry: path.join(relay, "src/index.ts"), formats: ["es"] },
    rollupOptions: { external: ["cloudflare:workers"] },
  },
});
const [worker] = api.output;
if (api.output.length !== 1 || worker.type !== "chunk" || !worker.exports.includes("default")
  || !worker.exports.includes("RemoteRoom") || worker.imports.some(id => id !== "cloudflare:workers")) {
  throw new Error("Expected a self-contained Worker exporting RemoteRoom");
}

const types = {
  ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8", ".webmanifest": "application/manifest+json",
  ".png": "image/png", ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8",
};
const assets = {};
function add(name, contents) {
  const data = Buffer.from(contents);
  const ext = path.extname(name);
  const mime = types[ext];
  if (!mime || assets["/" + name]) throw new Error("Unexpected relay asset " + name);
  // Cloudflare's direct-upload manifest accepts at most 32 hex characters.
  const hash = createHash("sha256").update(data).update(ext).digest("hex").slice(0, 32);
  assets["/" + name] = { mime, hash, size: data.length, content: data.toString("base64") };
}
for (const entry of web.output) {
  const name = entry.fileName;
  if (!/^(index\.html|assets\/[\w-]+\.(js|css)|engine-logos\/((unity|godot)\.svg|(tuanjie|unreal)\.png|NOTICE\.txt))$/.test(name)) {
    throw new Error("Unexpected mobile output " + name);
  }
  add(name, entry.type === "chunk" ? entry.code : entry.source);
}
for (const name of ["icon-192.png", "icon-512.png", "manifest.webmanifest", "sw.js"]) {
  const source = path.join(mobile, "public", name);
  if (!lstatSync(source).isFile()) throw new Error("Invalid mobile asset " + name);
  add(name, await readFile(source));
}
if (!assets["/index.html"]) throw new Error("Missing mobile entry");
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, JSON.stringify({ worker: worker.code, assets }));
