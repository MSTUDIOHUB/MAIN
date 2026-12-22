import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// The user's Node installation has no access to MAIN's development dependencies.
export async function buildFeishuSidecar(outfile) {
  await build({
    entryPoints: [fileURLToPath(new URL("./feishu_adapter_sidecar.mjs", import.meta.url))],
    outfile,
    bundle: true,
    platform: "node",
    target: "node18",
    format: "esm",
    // The SDK reads its package metadata relative to __dirname. Its CommonJS
    // dependencies also load built-in Node modules with require.
    banner: { js: [
      'import { createRequire } from "node:module";',
      'import { fileURLToPath } from "node:url";',
      'const require = createRequire(import.meta.url);',
      'const __dirname = fileURLToPath(new URL(".", import.meta.url));',
    ].join("\n") },
    minify: true,
    legalComments: "eof",
  });
}
